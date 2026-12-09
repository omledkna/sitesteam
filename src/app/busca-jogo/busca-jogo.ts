import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  NgZone,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  Observable,
  Subject,
  debounceTime,
  distinctUntilChanged,
  finalize,
  map,
  of,
  switchMap
} from 'rxjs';
import { ResultadoBuscaSteam, SteamService } from '../services/steam';

interface ResultadoPesquisa {
  termo: string;
  itens: ResultadoBuscaSteam[];
}

interface ItemDropdown {
  jogo: ResultadoBuscaSteam;
  adicionado: boolean;
  preco: string | null;
}

const MIN_CARACTERES = 2;
const DEBOUNCE_MS = 350;

// Intl.NumberFormat é caro de criar: um por moeda, reaproveitado
const formatadoresMoeda = new Map<string, Intl.NumberFormat>();

function formatarPreco(jogo: ResultadoBuscaSteam): string | null {
  if (!jogo.price) return null;

  try {
    const moeda = jogo.price.currency || 'BRL';
    let formatador = formatadoresMoeda.get(moeda);
    if (!formatador) {
      formatador = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: moeda });
      formatadoresMoeda.set(moeda, formatador);
    }
    return formatador.format(jogo.price.final / 100);
  } catch {
    return null;
  }
}

@Component({
  selector: 'app-busca-jogo',
  templateUrl: './busca-jogo.html',
  styleUrl: './busca-jogo.css',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class BuscaJogo {
  private readonly steamService = inject(SteamService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly zone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);

  /** AppIDs que já estão no painel. */
  readonly idsNoPainel = input.required<ReadonlySet<number>>();
  readonly jogoSelecionado = output<ResultadoBuscaSteam>();

  private readonly lista = viewChild<ElementRef<HTMLUListElement>>('lista');
  private readonly termo$ = new Subject<string>();
  private desregistrarGlobais: (() => void) | null = null;

  readonly termo = signal('');
  readonly termoLimpo = computed(() => this.termo().trim());
  readonly buscando = signal(false);
  readonly resultados = signal<ResultadoBuscaSteam[]>([]);
  readonly aberto = signal(false);
  readonly indiceAtivo = signal(-1);

  /** View-model do dropdown: preço e "já adicionado" calculados uma única vez por mudança. */
  readonly itens = computed<ItemDropdown[]>(() => {
    const ids = this.idsNoPainel();
    return this.resultados().map((jogo) => ({
      jogo,
      adicionado: ids.has(jogo.id),
      preco: formatarPreco(jogo)
    }));
  });

  readonly idAtivo = computed(() => {
    const i = this.indiceAtivo();
    return i >= 0 ? `opcao-busca-${i}` : null;
  });

  constructor() {
    // debounce + distinct + switchMap: cancela a requisição anterior (o HttpClient aborta o XHR)
    this.termo$
      .pipe(
        map((valor) => valor.trim()),
        debounceTime(DEBOUNCE_MS),
        distinctUntilChanged(),
        switchMap((termo): Observable<ResultadoPesquisa | null> => {
          if (termo.length < MIN_CARACTERES) {
            return of(null);
          }
          this.buscando.set(true);
          return this.steamService.buscarJogosPorNome(termo).pipe(
            map((itens) => ({ termo, itens })),
            finalize(() => this.buscando.set(false))
          );
        }),
        takeUntilDestroyed()
      )
      .subscribe((resultado) => {
        // Ignora respostas de um termo que não é mais o digitado
        if (!resultado || resultado.termo !== this.termoLimpo()) return;

        this.resultados.set(resultado.itens);
        this.indiceAtivo.set(-1);

        // Só abre se o usuário ainda estiver com o foco na busca
        if (this.host.nativeElement.contains(document.activeElement)) {
          this.abrir();
        }
      });

    this.destroyRef.onDestroy(() => this.desregistrarGlobais?.());
  }

  aoDigitar(event: Event) {
    const valor = (event.target as HTMLInputElement).value;
    this.termo.set(valor);
    this.indiceAtivo.set(-1);

    if (valor.trim().length < MIN_CARACTERES) {
      if (this.resultados().length > 0) this.resultados.set([]);
      this.fechar();
    }

    this.termo$.next(valor);
  }

  aoFocar() {
    if (this.resultados().length > 0 && this.termoLimpo().length >= MIN_CARACTERES) {
      this.abrir();
    }
  }

  aoTeclar(event: KeyboardEvent) {
    if (!this.aberto()) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        this.aoFocar();
      }
      return;
    }

    const itens = this.itens();
    if (itens.length === 0) return;

    switch (event.key) {
      case 'ArrowDown': {
        event.preventDefault();
        const proximo = (this.indiceAtivo() + 1) % itens.length;
        this.indiceAtivo.set(proximo);
        this.rolarParaItem(proximo);
        break;
      }
      case 'ArrowUp': {
        event.preventDefault();
        const atual = this.indiceAtivo();
        const anterior = atual <= 0 ? itens.length - 1 : atual - 1;
        this.indiceAtivo.set(anterior);
        this.rolarParaItem(anterior);
        break;
      }
      case 'Enter': {
        const item = itens[this.indiceAtivo()];
        if (item && !item.adicionado) {
          event.preventDefault();
          this.escolher(item.jogo);
        }
        break;
      }
    }
  }

  escolher(jogo: ResultadoBuscaSteam) {
    this.jogoSelecionado.emit(jogo);
    this.limpar();
  }

  private limpar() {
    this.termo.set('');
    this.resultados.set([]);
    this.fechar();
    this.termo$.next('');
  }

  private abrir() {
    if (this.aberto()) return;
    this.aberto.set(true);
    this.registrarGlobais();
  }

  private fechar() {
    this.aberto.set(false);
    this.indiceAtivo.set(-1);
    this.desregistrarGlobais?.();
    this.desregistrarGlobais = null;
  }

  /**
   * Listeners de `document` só existem ENQUANTO o dropdown está aberto e rodam fora da zona:
   * só voltam ao Angular (zone.run) quando realmente é preciso fechar.
   */
  private registrarGlobais() {
    this.zone.runOutsideAngular(() => {
      const aoPressionar = (event: PointerEvent) => {
        const alvo = event.target;
        if (alvo instanceof Node && !this.host.nativeElement.contains(alvo)) {
          this.zone.run(() => this.fechar());
        }
      };
      const aoTeclarGlobal = (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
          this.zone.run(() => this.fechar());
        }
      };

      document.addEventListener('pointerdown', aoPressionar);
      document.addEventListener('keydown', aoTeclarGlobal);

      this.desregistrarGlobais = () => {
        document.removeEventListener('pointerdown', aoPressionar);
        document.removeEventListener('keydown', aoTeclarGlobal);
      };
    });
  }

  private rolarParaItem(indice: number) {
    this.lista()?.nativeElement.children[indice]?.scrollIntoView({ block: 'nearest' });
  }
}