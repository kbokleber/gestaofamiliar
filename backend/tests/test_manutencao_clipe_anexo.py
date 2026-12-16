"""A lista sem anexos precisa informar quem tem anexo (clipe na linha)."""

from datetime import datetime, timezone

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api.deps import get_current_family, get_current_user
from app.api.v1.endpoints.maintenance import router
from app.db.base import Base, get_db
from app.models.family import Family
from app.models.maintenance import Equipment, MaintenanceOrder
from app.models.user import User

ANEXOS = '[{"name": "nota.pdf", "data": "data:application/pdf;base64,JVBERg=="}]'


@pytest.fixture()
def cliente():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(bind=engine)
    db = sessionmaker(bind=engine)()
    agora = datetime.now(timezone.utc)
    db.add(Family(id=1, name="Teste", codigo_unico="teste", created_at=agora, updated_at=agora))
    usuario = User(
        id=1, username="u", password="x", email="", first_name="", last_name="", family_id=1,
        is_staff=False, is_superuser=False, is_active=True, is_child=False, date_joined=agora,
    )
    db.add(usuario)
    db.flush()
    for i, docs in ((1, ANEXOS), (2, None), (3, "[]")):
        db.add(Equipment(
            id=i, family_id=1, name=f"Equip {i}", type="OUTRO", brand="", model="", serial_number="",
            status="OPERACIONAL", service_provider="", notes="", owner_id=1, documents=docs,
            created_at=agora, updated_at=agora,
        ))
        db.add(MaintenanceOrder(
            id=i, equipment_id=i, title=f"Ordem {i}", description="", status="PENDENTE", priority="MEDIA",
            service_provider="", completion_date=agora, cost=0, warranty_terms="", invoice_number="",
            notes="", documents=docs, created_by_id=1, created_at=agora, updated_at=agora,
        ))
    db.commit()

    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_current_user] = lambda: usuario
    app.dependency_overrides[get_current_family] = lambda: 1
    yield TestClient(app)
    db.close()


@pytest.mark.parametrize("url", ["/equipment", "/orders"])
def test_lista_sem_anexos_informa_quem_tem_anexo(cliente, url):
    resposta = cliente.get(url, params={"include_documents": False})
    assert resposta.status_code == 200, resposta.text
    itens = {item["id"]: item for item in resposta.json()}
    assert {i: itens[i]["has_documents"] for i in (1, 2, 3)} == {1: True, 2: False, 3: False}
    assert all(item["documents"] is None for item in itens.values())


def test_ordens_filtradas_por_status_sem_diferenciar_maiusculas(cliente):
    db = cliente.app.dependency_overrides[get_db]()
    db.get(MaintenanceOrder, 2).status = "pendente"
    db.get(MaintenanceOrder, 3).status = "CONCLUIDA"
    db.commit()

    resposta = cliente.get("/orders", params={"include_documents": False, "status": "PENDENTE"})

    assert resposta.status_code == 200, resposta.text
    assert sorted(item["id"] for item in resposta.json()) == [1, 2]
