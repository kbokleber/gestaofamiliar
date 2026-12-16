/** Falha passageira: sem resposta (rede caiu) ou erro 5xx (servidor reiniciando, ex.: durante uma publicação). */
export function falhaPassageira(erro: unknown): boolean {
  const e = erro as { isAxiosError?: boolean; response?: { status?: number } } | null
  if (!e?.isAxiosError) return false
  return !e.response || (e.response.status ?? 0) >= 500
}

/** Repete a chamada só em falha passageira, esperando cada intervalo (ms). */
export async function tentarDeNovo<T>(chamada: () => Promise<T>, esperas: number[] = [1000, 3000, 6000]): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await chamada()
    } catch (erro) {
      if (i >= esperas.length || !falhaPassageira(erro)) throw erro
      await new Promise((resolve) => setTimeout(resolve, esperas[i]))
    }
  }
}
