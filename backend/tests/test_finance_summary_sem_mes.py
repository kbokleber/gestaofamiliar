"""Resumo financeiro (GET /finance/summary) chamado só com o ano: não pode quebrar a geração de recorrências."""

import logging
from datetime import date, datetime, timezone
from decimal import Decimal

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api.deps import get_current_family, get_current_user
from app.api.v1.endpoints.finance import router
from app.db.base import Base, get_db
from app.models import *  # noqa: F401, F403 - registra todos os modelos
from app.models.family import Family
from app.models.finance import FinanceEntry, FinanceRecurrence
from app.models.user import User
from app.utils.recurrence_generation import mes_para_gerar_no_resumo


@pytest.fixture()
def ambiente():
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    db = sessionmaker(bind=engine)()
    agora = datetime.now(timezone.utc)
    db.add(Family(id=1, name="Bueno", codigo_unico="bueno", created_at=agora, updated_at=agora))
    db.flush()
    usuario = User(
        id=1, username="kleber", password="x", email="", first_name="Kleber", last_name="",
        is_staff=False, is_superuser=False, is_active=True, is_child=False,
        date_joined=agora, family_id=1, allowed_menus=["finance"],
    )
    db.add(usuario)
    db.add(FinanceRecurrence(
        id=1, family_id=1, description="Aluguel", amount=Decimal("100.00"), type="EXPENSE",
        day_of_month=5, is_active=True, created_by_id=1,
    ))
    db.commit()

    app = FastAPI()
    app.include_router(router, prefix="/api/v1/finance")

    def _db():
        try:
            yield db
        finally:
            pass

    async def _user():
        return usuario

    async def _familia():
        return 1

    app.dependency_overrides[get_db] = _db
    app.dependency_overrides[get_current_user] = _user
    app.dependency_overrides[get_current_family] = _familia
    yield {"cliente": TestClient(app), "db": db}
    db.close()


def _lancamentos(db):
    return db.query(FinanceEntry).filter(FinanceEntry.recurrence_id == 1).all()


def test_so_com_ano_atual_gera_o_mes_atual_sem_erro(ambiente, caplog):
    hoje = date.today()
    with caplog.at_level(logging.ERROR):
        resposta = ambiente["cliente"].get(f"/api/v1/finance/summary?year={hoje.year}")
    assert resposta.status_code == 200
    assert "Erro na auto-geração de recorrências" not in caplog.text
    gerados = _lancamentos(ambiente["db"])
    assert len(gerados) == 1
    assert (gerados[0].date.year, gerados[0].date.month, gerados[0].date.day) == (hoje.year, hoje.month, 5)
    # Formato da resposta continua o do ano todo.
    assert len(resposta.json()["monthly_data"]) == 12


def test_so_com_ano_chamado_de_novo_nao_duplica(ambiente):
    ano = date.today().year
    ambiente["cliente"].get(f"/api/v1/finance/summary?year={ano}")
    ambiente["cliente"].get(f"/api/v1/finance/summary?year={ano}")
    assert len(_lancamentos(ambiente["db"])) == 1


def test_so_com_outro_ano_nao_gera_nada_e_nao_loga_erro(ambiente, caplog):
    with caplog.at_level(logging.ERROR):
        resposta = ambiente["cliente"].get("/api/v1/finance/summary?year=2000")
    assert resposta.status_code == 200
    assert "Erro na auto-geração de recorrências" not in caplog.text
    assert _lancamentos(ambiente["db"]) == []


def test_com_mes_continua_gerando_o_mes_pedido(ambiente):
    resposta = ambiente["cliente"].get("/api/v1/finance/summary?year=2030&month=3")
    assert resposta.status_code == 200
    gerados = _lancamentos(ambiente["db"])
    assert [(g.date.year, g.date.month, g.date.day) for g in gerados] == [(2030, 3, 5)]


def test_mes_para_gerar_no_resumo():
    hoje = date(2026, 12, 11)
    assert mes_para_gerar_no_resumo(None, 2026, hoje) == 12
    assert mes_para_gerar_no_resumo(0, 2026, hoje) == 12
    assert mes_para_gerar_no_resumo(None, 2025, hoje) is None
    assert mes_para_gerar_no_resumo(3, 2030, hoje) == 3
    assert mes_para_gerar_no_resumo(13, 2026, hoje) is None
    assert mes_para_gerar_no_resumo(-1, 2026, hoje) is None
