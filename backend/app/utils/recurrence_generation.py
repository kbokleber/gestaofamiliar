from datetime import date
from typing import Optional


def resolve_months_to_process(month: Optional[int]) -> list[int]:
    if month is None:
        return list(range(1, 13))

    if month < 1 or month > 12:
        raise ValueError("Mês inválido. Informe um valor entre 1 e 12.")

    return [month]


def mes_para_gerar_no_resumo(month: Optional[int], year: int, hoje: date) -> Optional[int]:
    """Mês em que o resumo gera as recorrências, ou None para não gerar.

    Com month, é o próprio mês (1-12; fora disso não gera). Sem month (resumo do ano todo) não há mês
    visualizado: vale o mês atual se o ano pedido for o atual; em outro ano não gera nada.
    """
    if month:
        return month if 1 <= month <= 12 else None
    return hoje.month if year == hoje.year else None
