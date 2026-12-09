import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, forkJoin, map, catchError, of } from 'rxjs';

export interface DadosJogoSteam {
  appId: number;
  nome: string;
  jogadores: number;
  preco: number;
  precoFormatado: string;
  notaMetacritic: number;
}

export interface ResultadoBuscaSteam {
  id: number;
  name: string;
  tiny_image: string;
  price?: {
    currency: string;
    initial: number;
    final: number;
  };
}

interface RespostaPlayers {
  response?: {
    player_count?: number;
  };
}

interface RespostaLoja {
  [appId: string]: {
    success: boolean;
    data?: {
      name: string;
      is_free: boolean;
      price_overview?: {
        final: number;
        final_formatted: string;
      };
      metacritic?: {
        score: number;
      };
    };
  };
}

interface RespostaBusca {
  items?: ResultadoBuscaSteam[];
}

@Injectable({ providedIn: 'root' })
export class SteamService {
  private http = inject(HttpClient);

  buscarJogosPorNome(termo: string): Observable<ResultadoBuscaSteam[]> {
    const query = encodeURIComponent(termo.trim());
    return this.http
      .get<RespostaBusca>(`/steam-store/api/storesearch/?term=${query}&l=portuguese&cc=BR`)
      .pipe(
        map((res) => res.items ?? []),
        catchError(() => of([]))
      );
  }

  buscarDadosJogo(appId: number, nomePadrao: string): Observable<DadosJogoSteam> {
    const reqJogadores = this.http
      .get<RespostaPlayers>(`/steam-api/ISteamUserStats/GetNumberOfCurrentPlayers/v1/?appid=${appId}`)
      .pipe(
        map((res) => res.response?.player_count ?? 0),
        catchError(() => of(0))
      );

    const reqLoja = this.http
      .get<RespostaLoja>(`/steam-store/api/appdetails?appids=${appId}&cc=br&l=portuguese`)
      .pipe(
        map((res) => res[String(appId)]?.data),
        catchError(() => of(undefined))
      );

    return forkJoin([reqJogadores, reqLoja]).pipe(
      map(([jogadores, loja]) => {
        const gratis = loja?.is_free ?? false;
        const precoCentavos = loja?.price_overview?.final ?? 0;

        return {
          appId,
          nome: loja?.name || nomePadrao,
          jogadores,
          preco: gratis ? 0 : precoCentavos / 100,
          precoFormatado: gratis
            ? 'Gratuito'
            : (loja?.price_overview?.final_formatted ?? 'Indisponível'),
          notaMetacritic: loja?.metacritic?.score ?? 0
        };
      })
    );
  }
}