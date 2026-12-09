import {
  ChangeDetectionStrategy,
  Component,
  OnInit,
  PLATFORM_ID,
  computed,
  inject,
  signal
} from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  Observable,
  Subject,
  catchError,
  finalize,
  from,
  mergeMap,
  of,
  switchMap,
  toArray
} from 'rxjs';
import {
  ChartComponent,
  ApexAxisChartSeries,
  ApexChart,
  ApexXAxis,
  ApexYAxis,
  ApexTitleSubtitle,
  ApexPlotOptions,
  ApexTheme,
  ApexGrid,
  ApexDataLabels,
  ApexTooltip,
  ApexStates
} from 'ng-apexcharts';
import { SteamService, DadosJogoSteam, ResultadoBuscaSteam } from './services/steam';
import { BuscaJogo } from './busca-jogo/busca-jogo';

interface ItemListaJogo {
  appId: number;
  nome: string;
}

interface DadosSerie {
  nomes: string[];
  valores: number[];
}

interface LinhaTabela {
  appId: number;
  nome: string;
  jogadores: string;
  nota: string;
  classeNota: string;
  preco: string;
  gratis: boolean;
  indisponivel: boolean;
}

// ===== Constantes (criadas uma única vez) =====
const COR_TEXTO = '#c7d5e0';
const COR_AZUL = '#66c0f4';
const COR_VERDE = '#75b022';
const COR_EIXO = '#2a475e';
const COR_GRID = 'rgba(102, 192, 244, 0.12)';
const FONTE = "'Motiva Sans', 'Segoe UI', Roboto, Arial, sans-serif";

/** Quantos jogos são consultados em paralelo no recarregamento completo (2 requisições cada). */
const CONCORRENCIA_JOGOS = 3;

const NUMERO_PT_BR = new Intl.NumberFormat('pt-BR');

// ===== Funções puras auxiliares =====
function itemValido(valor: unknown): valor is ItemListaJogo {
  return (
    typeof valor === 'object' &&
    valor !== null &&
    typeof (valor as ItemListaJogo).appId === 'number' &&
    typeof (valor as ItemListaJogo).nome === 'string'
  );
}

function compararJogos(a: DadosJogoSteam, b: DadosJogoSteam): number {
  return b.jogadores - a.jogadores || a.appId - b.appId;
}

function jogosIguais(a: DadosJogoSteam[], b: DadosJogoSteam[]): boolean {
  return (
    a.length === b.length &&
    a.every((j, i) => {
      const o = b[i];
      return (
        !!o &&
        j.appId === o.appId &&
        j.nome === o.nome &&
        j.jogadores === o.jogadores &&
        j.preco === o.preco &&
        j.precoFormatado === o.precoFormatado &&
        j.notaMetacritic === o.notaMetacritic
      );
    })
  );
}

function arraysIguais<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function seriesIguais(a: DadosSerie, b: DadosSerie): boolean {
  return arraysIguais(a.nomes, b.nomes) && arraysIguais(a.valores, b.valores);
}

function classeNota(nota: number): string {
  if (nota <= 0) return 'nota-sem';
  if (nota >= 75) return 'nota-alta';
  if (nota >= 50) return 'nota-media';
  return 'nota-baixa';
}

function criarXaxis(categories: string[]): ApexXAxis {
  return {
    categories,
    labels: { style: { colors: COR_TEXTO, fontSize: '12px' } },
    axisBorder: { color: COR_EIXO },
    axisTicks: { color: COR_EIXO }
  };
}

/** Base comum dos gráficos: tema transparente e SEM animações. */
function criarChartBase(): ApexChart {
  return {
    type: 'bar',
    height: 350,
    background: 'transparent',
    foreColor: COR_TEXTO,
    fontFamily: FONTE,
    toolbar: { show: false },
    animations: { enabled: false }
  };
}

@Component({
  selector: 'app-root',
  imports: [ChartComponent, BuscaJogo],
  templateUrl: './app.html',
  styleUrl: './app.css',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class App implements OnInit {
  private readonly steamService = inject(SteamService);
  /** `true` só no navegador: no servidor (SSR/prerender) não existe localStorage nem proxy. */
  private readonly navegador = isPlatformBrowser(inject(PLATFORM_ID));

  // A ordem importa: estes campos são usados pelo inicializador de `listaBase`
  private readonly STORAGE_KEY = 'dashboard_steam_jogos';
  private readonly JOGOS_PADRAO: ItemListaJogo[] = [
    { appId: 730, nome: 'Counter-Strike 2' },
    { appId: 570, nome: 'Dota 2' },
    { appId: 578080, nome: 'PUBG: BATTLEGROUNDS' },
    { appId: 1172470, nome: 'Apex Legends' },
    { appId: 271590, nome: 'Grand Theft Auto V' },
    { appId: 413150, nome: 'Stardew Valley' }
  ];

  // Fluxos RxJS (encerrados automaticamente via takeUntilDestroyed)
  private readonly atualizarTudo$ = new Subject<void>();
  private readonly adicionar$ = new Subject<ItemListaJogo>();

  // ===== Estado =====
  readonly carregando = signal(false);
  /** Quantidade de jogos recém-adicionados ainda sendo consultados. */
  readonly pendentes = signal(0);

  readonly listaBase = signal<ItemListaJogo[]>(this.carregarListaSalva());

  /** `equal` evita notificar (e redesenhar) quando os dados vindos da API são idênticos. */
  readonly jogosDetalhados = signal<DadosJogoSteam[]>([], { equal: jogosIguais });

  /** AppIDs já no painel — passado ao componente de busca no lugar de chamar método no template. */
  readonly idsNoPainel = computed<ReadonlySet<number>>(
    () => new Set(this.listaBase().map((j) => j.appId))
  );

  /** Linhas da tabela já formatadas (nenhum método é chamado no template). */
  readonly linhas = computed<LinhaTabela[]>(() =>
    this.jogosDetalhados().map((j) => ({
      appId: j.appId,
      nome: j.nome,
      jogadores: NUMERO_PT_BR.format(j.jogadores),
      nota: j.notaMetacritic > 0 ? `${j.notaMetacritic}/100` : 'Sem nota',
      classeNota: classeNota(j.notaMetacritic),
      preco: j.precoFormatado,
      gratis: j.precoFormatado === 'Gratuito',
      indisponivel: j.precoFormatado === 'Indisponível'
    }))
  );

  // ===== Dados dos gráficos: só emitem nova referência se o CONTEÚDO mudou =====
  private readonly dadosPlayers = computed<DadosSerie>(
    () => {
      const jogos = this.jogosDetalhados();
      return {
        nomes: jogos.map((j) => j.nome),
        valores: jogos.map((j) => j.jogadores)
      };
    },
    { equal: seriesIguais }
  );

  private readonly dadosNota = computed<DadosSerie>(
    () => {
      const comNota = this.jogosDetalhados().filter((j) => j.notaMetacritic > 0);
      return {
        nomes: comNota.map((j) => j.nome),
        valores: comNota.map((j) => j.notaMetacritic)
      };
    },
    { equal: seriesIguais }
  );

  // ===== Configuração estável dos gráficos (referências nunca mudam) =====
  readonly tema: ApexTheme = { mode: 'dark' };

  readonly grid: ApexGrid = {
    borderColor: COR_GRID,
    strokeDashArray: 0
  };

  /** Remove os filtros SVG aplicados no hover/seleção das barras. */
  readonly estados: ApexStates = {
    hover: { filter: { type: 'none' } },
    active: { filter: { type: 'none' } }
  };

  // Gráfico 1: Jogadores Online
  readonly playersChart: ApexChart = criarChartBase();
  readonly playersPlot: ApexPlotOptions = {
    bar: { horizontal: true, borderRadius: 4, barHeight: '62%' }
  };
  readonly playersColors: string[] = [COR_AZUL];
  readonly playersDataLabels: ApexDataLabels = {
    enabled: true,
    formatter: (valor) => NUMERO_PT_BR.format(Number(valor)),
    style: { fontSize: '12px', colors: ['#ffffff'] }
  };
  readonly playersTooltip: ApexTooltip = {
    theme: 'dark',
    y: { formatter: (valor: number) => NUMERO_PT_BR.format(valor) }
  };
  readonly playersTitle: ApexTitleSubtitle = {
    text: 'Jogadores Online Agora (Tempo Real)',
    style: { color: '#ffffff', fontSize: '16px', fontWeight: 600, fontFamily: FONTE }
  };
  readonly playersSeries = computed<ApexAxisChartSeries>(() => [
    { name: 'Jogadores Online', data: this.dadosPlayers().valores }
  ]);
  readonly playersXaxis = computed<ApexXAxis>(() => criarXaxis(this.dadosPlayers().nomes));

  // Gráfico 2: Nota Metacritic
  readonly notaChart: ApexChart = criarChartBase();
  readonly notaPlot: ApexPlotOptions = { bar: { borderRadius: 4, columnWidth: '45%' } };
  readonly notaColors: string[] = [COR_VERDE];
  readonly notaYaxis: ApexYAxis = {
    min: 0,
    max: 100,
    labels: { style: { colors: COR_TEXTO } }
  };
  readonly notaDataLabels: ApexDataLabels = {
    enabled: true,
    style: { fontSize: '12px', colors: ['#ffffff'] }
  };
  readonly notaTooltip: ApexTooltip = {
    theme: 'dark',
    y: { formatter: (valor: number) => `${valor}/100` }
  };
  readonly notaTitle: ApexTitleSubtitle = {
    text: 'Nota Metacritic (0 a 100)',
    style: { color: '#ffffff', fontSize: '16px', fontWeight: 600, fontFamily: FONTE }
  };
  readonly notaSeries = computed<ApexAxisChartSeries>(() => [
    { name: 'Nota Metacritic', data: this.dadosNota().valores }
  ]);
  readonly notaXaxis = computed<ApexXAxis>(() => criarXaxis(this.dadosNota().nomes));

  constructor() {
    // Recarregamento completo (init, "Atualizar Dados", "Restaurar Padrão").
    // switchMap cancela a rodada anterior se uma nova começar.
    this.atualizarTudo$
      .pipe(
        switchMap(() => this.buscarTodos()),
        takeUntilDestroyed()
      )
      .subscribe((resultados) => {
        if (resultados) {
          this.aplicarAtualizacaoCompleta(resultados);
        }
      });

    // Adição incremental: consulta SOMENTE o jogo novo.
    this.adicionar$
      .pipe(
        mergeMap((item) => {
          this.pendentes.update((n) => n + 1);
          return this.steamService
            .buscarDadosJogo(item.appId, item.nome)
            .pipe(finalize(() => this.pendentes.update((n) => n - 1)));
        }),
        takeUntilDestroyed()
      )
      .subscribe((dados) => {
        // O jogo pode ter sido removido enquanto a requisição estava em andamento
        if (!this.idsNoPainel().has(dados.appId)) return;

        this.definirJogos([
          ...this.jogosDetalhados().filter((j) => j.appId !== dados.appId),
          dados
        ]);
      });
  }

  ngOnInit() {
    // No prerender (servidor) não há proxy nem usuário: os dados são buscados só no navegador
    if (this.navegador) {
      this.atualizarDados();
    }
  }

  // ===== localStorage (mesma chave e mesmo comportamento, só no navegador) =====

  private carregarListaSalva(): ItemListaJogo[] {
    if (this.navegador) {
      try {
        const salvo = localStorage.getItem(this.STORAGE_KEY);
        if (salvo) {
          const parsed: unknown = JSON.parse(salvo);
          if (Array.isArray(parsed)) {
            return parsed.filter(itemValido);
          }
        }
      } catch {
        // Caso o armazenamento esteja bloqueado ou corrompido, usa a lista padrão
      }
    }
    return [...this.JOGOS_PADRAO];
  }

  private salvarLista() {
    if (!this.navegador) return;

    try {
      localStorage.setItem(this.STORAGE_KEY, JSON.stringify(this.listaBase()));
    } catch {
      // Armazenamento bloqueado/cheio: o painel segue funcionando em memória
    }
  }

  // ===== Dados =====

  private definirJogos(jogos: DadosJogoSteam[]) {
    this.jogosDetalhados.set([...jogos].sort(compararJogos));
  }

  private buscarTodos(): Observable<DadosJogoSteam[] | null> {
    const lista = this.listaBase();

    if (lista.length === 0) {
      return of<DadosJogoSteam[]>([]);
    }

    this.carregando.set(true);

    return from(lista).pipe(
      mergeMap((item) => this.steamService.buscarDadosJogo(item.appId, item.nome), CONCORRENCIA_JOGOS),
      toArray(),
      catchError(() => of(null)),
      finalize(() => this.carregando.set(false))
    );
  }

  private aplicarAtualizacaoCompleta(resultados: DadosJogoSteam[]) {
    const ids = this.idsNoPainel();

    const mapa = new Map(
      resultados.filter((r) => ids.has(r.appId)).map((r) => [r.appId, r] as const)
    );

    // Preserva jogos adicionados individualmente enquanto o recarregamento estava em andamento
    for (const atual of this.jogosDetalhados()) {
      if (ids.has(atual.appId) && !mapa.has(atual.appId)) {
        mapa.set(atual.appId, atual);
      }
    }

    this.definirJogos([...mapa.values()]);
  }

  // ===== Ações =====

  atualizarDados() {
    this.atualizarTudo$.next();
  }

  restaurarPadrao() {
    this.listaBase.set([...this.JOGOS_PADRAO]);
    this.salvarLista();

    // Tira da tela, de imediato, os jogos que não fazem mais parte da lista
    const ids = this.idsNoPainel();
    this.jogosDetalhados.update((lista) => lista.filter((j) => ids.has(j.appId)));

    this.atualizarDados();
  }

  adicionarJogo(jogo: ResultadoBuscaSteam) {
    if (this.idsNoPainel().has(jogo.id)) return;

    const item: ItemListaJogo = { appId: jogo.id, nome: jogo.name };
    this.listaBase.update((lista) => [...lista, item]);
    this.salvarLista();

    this.adicionar$.next(item);
  }

  /** Sem HTTP: apenas filtra o estado local; os gráficos recalculam na hora. */
  removerJogo(appId: number) {
    this.listaBase.update((lista) => lista.filter((j) => j.appId !== appId));
    this.salvarLista();
    this.jogosDetalhados.update((lista) => lista.filter((j) => j.appId !== appId));
  }
}