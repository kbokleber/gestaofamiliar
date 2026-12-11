import logging
from fastapi import APIRouter, Depends, HTTPException, status, Query, File, UploadFile
from sqlalchemy.orm import Session, joinedload
from sqlalchemy import func, extract
from typing import List, Optional
from datetime import date, datetime, timedelta
from decimal import Decimal

from app.db.base import get_db
from app.models.user import User
from app.models.finance import FinanceCategory, FinanceEntry, FinanceImportCategoryRule, FinanceRecurrence
from app.schemas.finance import (
    FinanceCategory as CategorySchema, FinanceCategoryCreate, FinanceCategoryUpdate,
    FinanceEntry as EntrySchema, FinanceEntryCreate, FinanceEntryUpdate,
    FinanceRecurrence as RecurrenceSchema, FinanceRecurrenceCreate, FinanceRecurrenceUpdate,
    FinanceSummary,
    SuggestImportCategoriesRequest,
    SuggestImportCategoriesResponse,
    SuggestImportCategoryResult,
    FinanceEntryBulkCreate,
    FinanceEntryBulkResult,
    FinanceEntryBulkError,
    FinanceEntryBulkIds,
    FinanceEntryBulkCategoryBody,
    FinanceEntryBulkDeleteResult,
    FinanceEntryBulkCategoryResult,
    FinanceImportCategoryRule as ImportRuleSchema,
    FinanceImportCategoryRuleCreate,
    FinanceImportCategoryRuleUpdate,
)
from app.api.deps import get_current_user, get_current_family
from app.utils.ai_vision import analyze_receipt
from app.utils.category_matching import find_best_matching_category
from app.utils.installments import (
    build_installment_entries,
    find_duplicate_installment_entries,
    parse_installment_info,
)
from app.utils.recurrence_generation import mes_para_gerar_no_resumo, resolve_months_to_process
from app.utils.receipt_dates import resolve_receipt_date
from app.utils.bank_category_suggest import suggest_category_for_bank_line
from app.utils.import_category_rules import match_import_category_rule

logger = logging.getLogger(__name__)
router = APIRouter()


class LancamentoInvalido(ValueError):
    """Recusa nossa na importação em lote: a frase foi escrita aqui e pode ir para o usuário."""


# ----- CATEGORIES -----

@router.get("/categories", response_model=List[CategorySchema])
async def list_categories(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    family_id: Optional[int] = Depends(get_current_family)
):
    """Lista as categorias da família"""
    from app.api.deps import get_user_family_ids
    
    query = db.query(FinanceCategory).filter(FinanceCategory.is_active == True)
    
    if (current_user.is_superuser or current_user.is_staff) and family_id is None:
        family_ids = get_user_family_ids(current_user, db)
        query = query.filter(FinanceCategory.family_id.in_(family_ids))
    elif family_id:
        query = query.filter(FinanceCategory.family_id == family_id)
    else:
        return []

    return query.order_by(FinanceCategory.name).all()

@router.post("/categories", response_model=CategorySchema, status_code=status.HTTP_201_CREATED)
async def create_category(
    category_data: FinanceCategoryCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    family_id: Optional[int] = Depends(get_current_family)
):
    """Cria uma nova categoria"""
    from app.api.deps import get_user_family_ids
    
    # Se for admin sem family_id especificado, usar a primeira família do admin
    if (current_user.is_superuser or current_user.is_staff) and family_id is None:
        family_ids = get_user_family_ids(current_user, db)
        if not family_ids:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Nenhuma família encontrada")
        family_id = family_ids[0]
    elif family_id is None:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Família não especificada")

    try:
        dump = category_data.model_dump()
        now = datetime.now()
        category = FinanceCategory(
            **dump,
            family_id=family_id,
            created_by_id=current_user.id,
            created_at=now
        )
        db.add(category)
        db.commit()
        db.refresh(category)
        return category
    except Exception as e:
        db.rollback()
        import logging
        logging.error(f"Erro ao criar categoria: {str(e)} - Dump: {dump} - Family: {family_id}")
        raise

@router.put("/categories/{category_id}", response_model=CategorySchema)
async def update_category(
    category_id: int,
    category_data: FinanceCategoryUpdate,
    db: Session = Depends(get_db),
    family_id: Optional[int] = Depends(get_current_family)
):
    """Atualiza uma categoria"""
    category = db.query(FinanceCategory).filter(
        FinanceCategory.id == category_id
    )
    
    # Se não for superuser, filtrar pela família
    if family_id:
        category = category.filter(FinanceCategory.family_id == family_id)
        
    category = category.first()
    
    if not category:
        raise HTTPException(status_code=404, detail="Categoria não encontrada")
    
    update_data = category_data.model_dump(exclude_unset=True)
    for key, value in update_data.items():
        setattr(category, key, value)
    
    db.commit()
    db.refresh(category)
    return category

@router.delete("/categories/{category_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_category(
    category_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    family_id: Optional[int] = Depends(get_current_family)
):
    """Exclui uma categoria"""
    query = db.query(FinanceCategory).filter(FinanceCategory.id == category_id)
    
    if family_id:
        query = query.filter(FinanceCategory.family_id == family_id)
        
    category = query.first()
    
    if not category:
        raise HTTPException(status_code=404, detail="Categoria não encontrada")
    
    db.delete(category)
    db.commit()
    return None

# ----- IMPORT CATEGORY RULES -----


def _finance_family_id_or_400(
    db: Session,
    current_user: User,
    family_id: Optional[int],
) -> int:
    from app.api.deps import get_user_family_ids

    if (current_user.is_superuser or current_user.is_staff) and family_id is None:
        family_ids = get_user_family_ids(current_user, db)
        if not family_ids:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Nenhuma família encontrada",
            )
        return family_ids[0]
    if family_id is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Família não especificada",
        )
    return family_id


def _validate_rule_category(db: Session, *, family_id: int, category_id: int) -> FinanceCategory:
    cat = (
        db.query(FinanceCategory)
        .filter(
            FinanceCategory.id == category_id,
            FinanceCategory.family_id == family_id,
            FinanceCategory.is_active == True,
        )
        .first()
    )
    if not cat:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Categoria não encontrada para esta família ou inativa",
        )
    return cat


@router.get("/import-category-rules", response_model=List[ImportRuleSchema])
async def list_import_category_rules(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    family_id: Optional[int] = Depends(get_current_family),
):
    fid = _finance_family_id_or_400(db, current_user, family_id)
    return (
        db.query(FinanceImportCategoryRule)
        .options(joinedload(FinanceImportCategoryRule.category))
        .filter(FinanceImportCategoryRule.family_id == fid)
        .order_by(FinanceImportCategoryRule.priority.asc(), FinanceImportCategoryRule.id.asc())
        .all()
    )


@router.post("/import-category-rules", response_model=ImportRuleSchema, status_code=status.HTTP_201_CREATED)
async def create_import_category_rule(
    body: FinanceImportCategoryRuleCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    family_id: Optional[int] = Depends(get_current_family),
):
    fid = _finance_family_id_or_400(db, current_user, family_id)
    cat = _validate_rule_category(db, family_id=fid, category_id=body.category_id)
    if body.entry_type != "BOTH" and cat.type != body.entry_type:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Tipo da regra deve coincidir com o tipo da categoria (ou use BOTH)",
        )

    now = datetime.now()
    rule = FinanceImportCategoryRule(
        family_id=fid,
        category_id=body.category_id,
        pattern=body.pattern.strip(),
        entry_type=body.entry_type,
        priority=body.priority,
        is_active=body.is_active,
        created_by_id=current_user.id,
        created_at=now,
        updated_at=now,
    )
    db.add(rule)
    db.commit()
    db.refresh(rule)
    return db.query(FinanceImportCategoryRule).options(joinedload(FinanceImportCategoryRule.category)).filter(
        FinanceImportCategoryRule.id == rule.id
    ).first()


@router.put("/import-category-rules/{rule_id}", response_model=ImportRuleSchema)
async def update_import_category_rule(
    rule_id: int,
    body: FinanceImportCategoryRuleUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    family_id: Optional[int] = Depends(get_current_family),
):
    fid = _finance_family_id_or_400(db, current_user, family_id)
    rule = (
        db.query(FinanceImportCategoryRule)
        .filter(FinanceImportCategoryRule.id == rule_id, FinanceImportCategoryRule.family_id == fid)
        .first()
    )
    if not rule:
        raise HTTPException(status_code=404, detail="Regra não encontrada")

    data = body.model_dump(exclude_unset=True)
    if "pattern" in data and data["pattern"] is not None:
        data["pattern"] = data["pattern"].strip()
        if not data["pattern"]:
            raise HTTPException(status_code=400, detail="Padrão não pode ser vazio")

    new_cat_id = data.get("category_id", rule.category_id)
    if "category_id" in data or "entry_type" in data:
        _validate_rule_category(db, family_id=fid, category_id=new_cat_id)
        cat_check = db.query(FinanceCategory).filter(FinanceCategory.id == new_cat_id).first()
        et = data.get("entry_type", rule.entry_type)
        if et != "BOTH" and cat_check and cat_check.type != et:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Tipo da regra deve coincidir com o tipo da categoria (ou use BOTH)",
            )

    for key, value in data.items():
        setattr(rule, key, value)
    rule.updated_at = datetime.now()
    db.commit()
    return db.query(FinanceImportCategoryRule).options(joinedload(FinanceImportCategoryRule.category)).filter(
        FinanceImportCategoryRule.id == rule.id
    ).first()


@router.delete("/import-category-rules/{rule_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_import_category_rule(
    rule_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    family_id: Optional[int] = Depends(get_current_family),
):
    """Desativa a regra (soft delete)."""
    fid = _finance_family_id_or_400(db, current_user, family_id)
    rule = (
        db.query(FinanceImportCategoryRule)
        .filter(FinanceImportCategoryRule.id == rule_id, FinanceImportCategoryRule.family_id == fid)
        .first()
    )
    if not rule:
        raise HTTPException(status_code=404, detail="Regra não encontrada")
    rule.is_active = False
    rule.updated_at = datetime.now()
    db.commit()
    return None

# ----- ENTRIES -----

def _escape_like_pattern(term: str) -> str:
    """Escapa %, _ e \\ para uso seguro em ILIKE com escape='\\'."""
    return (
        term.replace("\\", "\\\\")
        .replace("%", "\\%")
        .replace("_", "\\_")
    )


@router.get("/entries", response_model=List[EntrySchema])
async def list_entries(
    start_date: Optional[date] = None,
    end_date: Optional[date] = None,
    category_id: Optional[int] = None,
    type: Optional[str] = None,
    is_paid: Optional[bool] = None,
    description_contains: Optional[str] = Query(
        None,
        max_length=200,
        description="Filtra lançamentos cuja descrição contenha o texto (sem diferenciar maiúsculas/minúsculas).",
    ),
    uncategorized_only: bool = Query(
        False,
        description="Quando true, retorna apenas lançamentos sem categoria (ignora category_id).",
    ),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    family_id: Optional[int] = Depends(get_current_family)
):
    """Lista os lançamentos com filtros"""
    from app.api.deps import get_user_family_ids
    
    query = db.query(FinanceEntry).options(joinedload(FinanceEntry.category))
    
    if (current_user.is_superuser or current_user.is_staff) and family_id is None:
        family_ids = get_user_family_ids(current_user, db)
        query = query.filter(FinanceEntry.family_id.in_(family_ids))
    elif family_id:
        query = query.filter(FinanceEntry.family_id == family_id)
    else:
        return []
    
    if start_date:
        query = query.filter(FinanceEntry.date >= start_date)
    if end_date:
        query = query.filter(FinanceEntry.date <= end_date)
    if uncategorized_only:
        query = query.filter(FinanceEntry.category_id.is_(None))
    elif category_id:
        query = query.filter(FinanceEntry.category_id == category_id)
    if type:
        query = query.filter(FinanceEntry.type == type)
    if is_paid is not None:
        query = query.filter(FinanceEntry.is_paid == is_paid)
    if description_contains:
        raw = description_contains.strip()
        if raw:
            pattern = f"%{_escape_like_pattern(raw)}%"
            query = query.filter(FinanceEntry.description.ilike(pattern, escape="\\"))

    entries = query.order_by(FinanceEntry.date.desc(), FinanceEntry.created_at.desc()).all()
    
    # Strip base64 content to save drastic bandwidth on massive lists
    import json
    for entry in entries:
        if entry.documents:
            try:
                db.expunge(entry)
                docs = json.loads(entry.documents)
                for d in docs:
                    if 'content' in d:
                        d['content'] = "" 
                entry.documents = json.dumps(docs)
            except Exception:
                pass
                
    return entries

@router.post("/entries", response_model=EntrySchema, status_code=status.HTTP_201_CREATED)
async def create_entry(
    entry_data: FinanceEntryCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    family_id: Optional[int] = Depends(get_current_family)
):
    """Cria um novo lançamento"""
    from app.api.deps import get_user_family_ids
    
    # Se for admin sem family_id especificado, usar a primeira família do admin
    if (current_user.is_superuser or current_user.is_staff) and family_id is None:
        family_ids = get_user_family_ids(current_user, db)
        if not family_ids:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Nenhuma família encontrada")
        family_id = family_ids[0]
    elif family_id is None:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Família não especificada")

    try:
        dump = entry_data.model_dump()
        now = datetime.now()
        entry = FinanceEntry(
            **dump,
            family_id=family_id,
            created_by_id=current_user.id,
            created_at=now,
            updated_at=now
        )
        db.add(entry)
        db.commit()
        db.refresh(entry)
        return entry
    except Exception as e:
        db.rollback()
        import logging
        logging.error(f"Erro ao criar lançamento: {str(e)} - Dump: {dump} - Family: {family_id} - User: {current_user.id}")
        raise


@router.post("/suggest-import-categories", response_model=SuggestImportCategoriesResponse)
async def suggest_import_categories(
    body: SuggestImportCategoriesRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    family_id: Optional[int] = Depends(get_current_family),
):
    """Sugere categorias para linhas de extrato (descrição + INCOME/EXPENSE)."""
    from app.api.deps import get_user_family_ids

    if (current_user.is_superuser or current_user.is_staff) and family_id is None:
        family_ids = get_user_family_ids(current_user, db)
        if not family_ids:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Nenhuma família encontrada",
            )
        family_id = family_ids[0]
    elif family_id is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Família não especificada",
        )

    categories = (
        db.query(FinanceCategory)
        .filter(
            FinanceCategory.family_id == family_id,
            FinanceCategory.is_active == True,
        )
        .all()
    )

    rules = (
        db.query(FinanceImportCategoryRule)
        .filter(
            FinanceImportCategoryRule.family_id == family_id,
            FinanceImportCategoryRule.is_active == True,
        )
        .order_by(FinanceImportCategoryRule.priority.asc(), FinanceImportCategoryRule.id.asc())
        .all()
    )
    cat_by_id = {c.id: c for c in categories}

    suggestions: List[SuggestImportCategoryResult] = []
    for item in body.items:
        if item.type not in ("INCOME", "EXPENSE"):
            suggestions.append(SuggestImportCategoryResult())
            continue
        rule_cat, rule_conf = match_import_category_rule(
            rules, cat_by_id, item.description, item.type
        )
        if rule_cat is not None:
            suggestions.append(
                SuggestImportCategoryResult(category_id=rule_cat.id, confidence=rule_conf)
            )
            continue
        cat, conf = suggest_category_for_bank_line(item.description, item.type, categories)
        if cat is None:
            suggestions.append(SuggestImportCategoryResult())
        else:
            suggestions.append(
                SuggestImportCategoryResult(category_id=cat.id, confidence=conf)
            )

    return SuggestImportCategoriesResponse(suggestions=suggestions)


@router.post("/entries/bulk", response_model=FinanceEntryBulkResult)
async def bulk_create_entries(
    payload: FinanceEntryBulkCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    family_id: Optional[int] = Depends(get_current_family),
):
    """Cria vários lançamentos; importação de extrato força is_paid=True."""
    from app.api.deps import get_user_family_ids

    if (current_user.is_superuser or current_user.is_staff) and family_id is None:
        family_ids = get_user_family_ids(current_user, db)
        if not family_ids:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Nenhuma família encontrada",
            )
        family_id = family_ids[0]
    elif family_id is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Família não especificada",
        )

    cat_by_id = {
        c.id: c
        for c in db.query(FinanceCategory).filter(
            FinanceCategory.family_id == family_id,
            FinanceCategory.is_active == True,
        ).all()
    }

    now = datetime.now()
    created = 0
    errors: List[FinanceEntryBulkError] = []

    for idx, entry_data in enumerate(payload.entries):
        try:
            with db.begin_nested():
                dump = entry_data.model_dump()
                if dump.get("type") not in ("INCOME", "EXPENSE"):
                    raise LancamentoInvalido("Tipo de lançamento inválido (use INCOME ou EXPENSE)")
                cat_id = dump.get("category_id")
                if cat_id is not None:
                    cat = cat_by_id.get(cat_id)
                    if cat is None:
                        raise LancamentoInvalido("Categoria não encontrada para esta família")
                    if cat.type != dump["type"]:
                        raise LancamentoInvalido(
                            "Categoria incompatível com o tipo do lançamento (receita/despesa)"
                        )
                dump["is_paid"] = True
                entry = FinanceEntry(
                    **dump,
                    family_id=family_id,
                    created_by_id=current_user.id,
                    created_at=now,
                    updated_at=now,
                )
                db.add(entry)
                db.flush()
            created += 1
        except LancamentoInvalido as e:
            errors.append(FinanceEntryBulkError(index=idx, detail=str(e)))
        except Exception:
            # O texto do banco traz o SQL e os valores do lançamento: fica só no log.
            logger.exception("Erro ao importar o lançamento de índice %s", idx)
            errors.append(FinanceEntryBulkError(index=idx, detail="Erro ao importar lançamento"))

    db.commit()
    return FinanceEntryBulkResult(created=created, errors=errors)


def _finance_entries_scope_query(
    db: Session,
    current_user: User,
    family_id: Optional[int],
):
    """Query base de lançamentos visíveis ao usuário (mesma regra de list_entries)."""
    from app.api.deps import get_user_family_ids

    query = db.query(FinanceEntry)
    if (current_user.is_superuser or current_user.is_staff) and family_id is None:
        family_ids = get_user_family_ids(current_user, db)
        if not family_ids:
            return None
        return query.filter(FinanceEntry.family_id.in_(family_ids))
    if family_id:
        return query.filter(FinanceEntry.family_id == family_id)
    return None


@router.post("/entries/bulk-delete", response_model=FinanceEntryBulkDeleteResult)
async def bulk_delete_entries(
    body: FinanceEntryBulkIds,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    family_id: Optional[int] = Depends(get_current_family),
):
    """Exclui vários lançamentos de uma vez (apenas IDs permitidos ao usuário)."""
    scope = _finance_entries_scope_query(db, current_user, family_id)
    if scope is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Família não especificada",
        )
    entries = scope.filter(FinanceEntry.id.in_(body.entry_ids)).all()
    deleted = 0
    for entry in entries:
        db.delete(entry)
        deleted += 1
    db.commit()
    return FinanceEntryBulkDeleteResult(deleted=deleted)


@router.patch("/entries/bulk-category", response_model=FinanceEntryBulkCategoryResult)
async def bulk_update_entries_category(
    body: FinanceEntryBulkCategoryBody,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    family_id: Optional[int] = Depends(get_current_family),
):
    """Define a mesma categoria em vários lançamentos; ignora tipo incompatível ou categoria inexistente."""
    scope = _finance_entries_scope_query(db, current_user, family_id)
    if scope is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Família não especificada",
        )
    entries = scope.filter(FinanceEntry.id.in_(body.entry_ids)).all()
    now = datetime.now()
    updated = 0
    skipped = 0

    for entry in entries:
        if body.category_id is None:
            entry.category_id = None
            entry.updated_at = now
            updated += 1
            continue
        cat = (
            db.query(FinanceCategory)
            .filter(
                FinanceCategory.id == body.category_id,
                FinanceCategory.family_id == entry.family_id,
                FinanceCategory.is_active == True,
            )
            .first()
        )
        if not cat or cat.type != entry.type:
            skipped += 1
            continue
        entry.category_id = cat.id
        entry.updated_at = now
        updated += 1

    db.commit()
    return FinanceEntryBulkCategoryResult(updated=updated, skipped=skipped)


@router.put("/entries/{entry_id}", response_model=EntrySchema)
async def update_entry(
    entry_id: int,
    entry_data: FinanceEntryUpdate,
    db: Session = Depends(get_db),
    family_id: Optional[int] = Depends(get_current_family)
):
    """Atualiza um lançamento"""
    query = db.query(FinanceEntry).filter(FinanceEntry.id == entry_id)
    
    if family_id:
        query = query.filter(FinanceEntry.family_id == family_id)
        
    entry = query.first()
    
    if not entry:
        raise HTTPException(status_code=404, detail="Lançamento não encontrado")
    
    update_data = entry_data.model_dump(exclude_unset=True)
    update_data['updated_at'] = datetime.now()
    for key, value in update_data.items():
        setattr(entry, key, value)
        
    db.commit()
    db.refresh(entry)
    return entry

@router.delete("/entries/{entry_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_entry(
    entry_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    family_id: Optional[int] = Depends(get_current_family)
):
    """Exclui um lançamento"""
    query = db.query(FinanceEntry).filter(FinanceEntry.id == entry_id)
    
    if family_id:
        query = query.filter(FinanceEntry.family_id == family_id)
        
    entry = query.first()
    
    if not entry:
        raise HTTPException(status_code=404, detail="Lançamento não encontrado")
    
    db.delete(entry)
    db.commit()
    return None

@router.get("/entries/{entry_id}/receipt")
async def get_receipt(
    entry_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    family_id: Optional[int] = Depends(get_current_family)
):
    """Retorna o arquivo do comprovante em formato original"""
    query = db.query(FinanceEntry).filter(FinanceEntry.id == entry_id)
    if family_id:
        query = query.filter(FinanceEntry.family_id == family_id)
    entry = query.first()
    
    if not entry or not entry.documents:
        raise HTTPException(status_code=404, detail="Comprovante não encontrado")
        
    import json, base64
    from fastapi.responses import Response
    
    try:
        docs = json.loads(entry.documents)
        if not docs:
            raise HTTPException(status_code=404)
        doc = docs[0]
        content = base64.b64decode(doc['content'])
        media_type = doc.get('type', 'application/octet-stream')
        from app.utils.file_response import content_disposition
        nome = str(doc.get('name') or 'comprovante')
        return Response(
            content=content,
            media_type=media_type,
            headers={"Content-Disposition": content_disposition(nome)},
        )
    except HTTPException:
        raise
    except Exception:
        logger.exception("Erro ao ler comprovante")
        raise HTTPException(status_code=500, detail="Erro ao ler comprovante")

@router.post("/upload-receipt", response_model=EntrySchema)
async def upload_receipt(
    file: UploadFile = File(...),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    family_id: Optional[int] = Depends(get_current_family)
):
    """
    Recebe um comprovante (imagem ou PDF), usa IA para extrair dados 
    e cadastra a despesa automaticamente.
    """
    from app.api.deps import get_user_family_ids
    
    # Se for admin sem family_id especificado, usar a primeira família do admin
    if (current_user.is_superuser or current_user.is_staff) and family_id is None:
        family_ids = get_user_family_ids(current_user, db)
        if not family_ids:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Nenhuma família encontrada")
        family_id = family_ids[0]
    elif family_id is None:
        raise HTTPException(status_code=400, detail="Família não identificada.")
        
    import time
    import logging
    logger = logging.getLogger(__name__)
    
    # Ler conteúdo do arquivo
    t0 = time.time()
    contents = await file.read()
    logger.info(f"[RECEIPT] Arquivo lido: {len(contents)} bytes em {time.time()-t0:.2f}s")
    
    # Chamar IA para analisar
    t1 = time.time()
    ai_data = analyze_receipt(contents, family_id, db, file.content_type)
    logger.info(f"[RECEIPT] IA processou em {time.time()-t1:.2f}s")
    
    if not ai_data:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Não foi possível extrair dados deste comprovante. Verifique a configuração de IA da família ou a qualidade do arquivo enviado."
        )
    
    # Resolver dados básicos
    try:
        amount_raw = ai_data.get("amount", 0)
        if isinstance(amount_raw, str):
            amount_raw = amount_raw.replace('R$', '').replace('$', '').replace(',', '.').replace(' ', '').strip()
        amount = Decimal(str(amount_raw))
        
        entry_date = resolve_receipt_date(ai_data, fallback_date=date.today())
    except Exception:
        amount = Decimal('0.00')
        entry_date = date.today()

    description = ai_data.get("description", "Lançamento via IA")
    current_installment, total_installments = parse_installment_info(ai_data)
    installment_entries = build_installment_entries(
        description=description,
        amount=amount,
        entry_date=entry_date,
        total_installments=total_installments,
        current_installment=current_installment,
        is_paid=True,
    )

    candidate_dates = sorted({entry["date"] for entry in installment_entries})
    candidate_amounts = sorted({entry["amount"] for entry in installment_entries})
    existing_entries = db.query(FinanceEntry).filter(
        FinanceEntry.family_id == family_id,
        FinanceEntry.type == 'EXPENSE',
        FinanceEntry.date.in_(candidate_dates),
        FinanceEntry.amount.in_(candidate_amounts),
    ).all()
    duplicate_entries = find_duplicate_installment_entries(
        existing_entries,
        installment_entries,
        entry_type='EXPENSE',
    )

    if duplicate_entries:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Comprovante já lançado anteriormente."
        )

    # 2. Resolver Categoria
    cat_name = ai_data.get("category_name", "Geral")
    available_categories = db.query(FinanceCategory).filter(
        FinanceCategory.family_id == family_id,
        FinanceCategory.type == 'EXPENSE',
        FinanceCategory.is_active == True,
    ).all()
    category = find_best_matching_category(
        available_categories,
        category_name=cat_name,
        description=description,
    )
    
    if not category:
        # Criar categoria automaticamente se não existir
        category = FinanceCategory(
            name=cat_name,
            type='EXPENSE',
            family_id=family_id,
            color='#6366f1', # Indigo default
            created_by_id=current_user.id
        )
        db.add(category)
        db.flush()
        
    # 3. Preparar Documento (Comprovante) em Base64 com compressão
    import base64
    import json
    from io import BytesIO
    from PIL import Image
    
    t2 = time.time()
    
    # Comprimir imagem para reduzir tempo de salvamento no banco
    compressed_contents = contents
    final_mime_type = file.content_type or "image/jpeg"
    
    if file.content_type and file.content_type.startswith("image/"):
        try:
            img = Image.open(BytesIO(contents))
            
            # Converter RGBA para RGB se necessário (para salvar como JPEG)
            if img.mode in ('RGBA', 'P'):
                img = img.convert('RGB')
            
            # Redimensionar se muito grande (max 1200px de largura)
            max_width = 1200
            if img.width > max_width:
                ratio = max_width / img.width
                new_size = (max_width, int(img.height * ratio))
                img = img.resize(new_size, Image.Resampling.LANCZOS)
            
            # Comprimir como JPEG com 85% de qualidade
            output = BytesIO()
            img.save(output, format='JPEG', quality=85, optimize=True)
            compressed_contents = output.getvalue()
            final_mime_type = "image/jpeg"
            
            original_size = len(contents)
            compressed_size = len(compressed_contents)
            logger.info(f"[RECEIPT] Imagem comprimida: {original_size} -> {compressed_size} bytes ({100*compressed_size/original_size:.0f}%)")
        except Exception as e:
            logger.warning(f"[RECEIPT] Falha ao comprimir imagem: {e}, usando original")
    
    b64_str = base64.b64encode(compressed_contents).decode('utf-8')
    # O sistema usa um array de docs [ { "name": "...", "content": "base64..." } ]
    # mas o modelo diz "JSON com array de documentos base64". 
    # Vou seguir o padrão de outras telas que salvam um JSON array.
    doc_obj = {
        "name": file.filename or "comprovante.jpg",
        "type": final_mime_type,
        "content": b64_str
    }
    documents_json = json.dumps([doc_obj])
    logger.info(f"[RECEIPT] Base64 preparado: {len(documents_json)} chars em {time.time()-t2:.2f}s")
        
    created_entries: list[FinanceEntry] = []
    now = datetime.now()
    for index, installment_entry in enumerate(installment_entries):
        notes = None
        if total_installments > 1 and index > 0:
            notes = f"Gerado automaticamente a partir de comprovante parcelado ({current_installment}/{total_installments})."

        entry = FinanceEntry(
            description=installment_entry["description"],
            amount=installment_entry["amount"],
            date=installment_entry["date"],
            type='EXPENSE',
            category_id=category.id,
            family_id=family_id,
            created_by_id=current_user.id,
            created_at=now,
            updated_at=now,
            is_paid=installment_entry["is_paid"],
            notes=notes,
            documents=documents_json if index == 0 else None
        )
        db.add(entry)
        created_entries.append(entry)

    t3 = time.time()
    db.commit()
    logger.info(f"[RECEIPT] Commit em {time.time()-t3:.2f}s")
    
    t4 = time.time()
    db.refresh(created_entries[0])
    logger.info(f"[RECEIPT] Refresh em {time.time()-t4:.2f}s")
    logger.info(f"[RECEIPT] TOTAL: {time.time()-t0:.2f}s")

    return created_entries[0]

# ----- RECURRENCES -----

@router.get("/recurrences", response_model=List[RecurrenceSchema])
async def list_recurrences(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    family_id: Optional[int] = Depends(get_current_family)
):
    """Lista as recorrências ativas"""
    from app.api.deps import get_user_family_ids
    
    query = db.query(FinanceRecurrence).options(joinedload(FinanceRecurrence.category))
    
    if (current_user.is_superuser or current_user.is_staff) and family_id is None:
        family_ids = get_user_family_ids(current_user, db)
        query = query.filter(FinanceRecurrence.family_id.in_(family_ids))
    elif family_id:
        query = query.filter(FinanceRecurrence.family_id == family_id)
    else:
        return []
        
    return query.all()

@router.post("/recurrences", response_model=RecurrenceSchema, status_code=status.HTTP_201_CREATED)
async def create_recurrence(
    recurrence_data: FinanceRecurrenceCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    family_id: Optional[int] = Depends(get_current_family)
):
    """Cria uma nova configuração de recorrência"""
    from app.api.deps import get_user_family_ids
    
    # Se for admin sem family_id especificado, usar a primeira família do admin
    if (current_user.is_superuser or current_user.is_staff) and family_id is None:
        family_ids = get_user_family_ids(current_user, db)
        if not family_ids:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Nenhuma família encontrada")
        family_id = family_ids[0]
    elif family_id is None:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Família não especificada")

    recurrence = FinanceRecurrence(
        **recurrence_data.model_dump(),
        family_id=family_id,
        created_by_id=current_user.id,
        created_at=datetime.now()
    )
    db.add(recurrence)
    db.commit()
    db.refresh(recurrence)
    return recurrence

@router.put("/recurrences/{recurrence_id}", response_model=RecurrenceSchema)
async def update_recurrence(
    recurrence_id: int,
    recurrence_data: FinanceRecurrenceUpdate,
    db: Session = Depends(get_db),
    family_id: Optional[int] = Depends(get_current_family)
):
    """Atualiza uma recorrência"""
    query = db.query(FinanceRecurrence).filter(FinanceRecurrence.id == recurrence_id)
    
    if family_id:
        query = query.filter(FinanceRecurrence.family_id == family_id)
        
    recurrence = query.first()
    
    if not recurrence:
        raise HTTPException(status_code=404, detail="Recorrência não encontrada")
    
    update_data = recurrence_data.model_dump(exclude_unset=True)
    for key, value in update_data.items():
        setattr(recurrence, key, value)
        
    db.commit()
    db.refresh(recurrence)
    return recurrence

@router.delete("/recurrences/{recurrence_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_recurrence(
    recurrence_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    family_id: Optional[int] = Depends(get_current_family)
):
    """Exclui uma recorrência"""
    query = db.query(FinanceRecurrence).filter(FinanceRecurrence.id == recurrence_id)
    
    if family_id:
        query = query.filter(FinanceRecurrence.family_id == family_id)
        
    recurrence = query.first()
    
    if not recurrence:
        raise HTTPException(status_code=404, detail="Recorrência não encontrada")
    
    db.delete(recurrence)
    db.commit()
    return None

# ----- DASHBOARD & SUMMARY -----

@router.get("/summary", response_model=FinanceSummary)
async def get_finance_summary(
    month: Optional[int] = Query(None),
    year: int = Query(default=datetime.now().year),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    family_id: Optional[int] = Depends(get_current_family)
):
    """Obtém o resumo financeiro do mês"""
    from app.api.deps import get_user_family_ids
    
    # Resolver family_ids para o filtro
    if (current_user.is_superuser or current_user.is_staff) and family_id is None:
        f_ids = get_user_family_ids(current_user, db)
    elif family_id:
        f_ids = [family_id]
    else:
        f_ids = []

    # Opcional: Gerar recorrências automaticamente para o mês visualizado
    now_dt = datetime.now()
    # Sem month (resumo do ano todo) não há "mês visualizado": usa o mês atual se o ano for o atual; senão não gera.
    mes_geracao = mes_para_gerar_no_resumo(month, year, now_dt.date())
    if f_ids and mes_geracao:
        # Tentar gerar para cada família encontrada (simplificado)
        for fid in f_ids:
            try:
                # Reutilizando a lógica de geração interna (pode ser refatorado depois)
                query_rec = db.query(FinanceRecurrence).filter(
                    FinanceRecurrence.family_id == fid,
                    FinanceRecurrence.is_active == True
                )
                recurrences = query_rec.all()
                month_start = date(year, mes_geracao, 1)
                
                for rec in recurrences:
                    # Verificar se o mês visualizado está dentro da vigência da recorrência
                    month_start = date(year, mes_geracao, 1)
                    # Último dia do mês visualizado
                    if mes_geracao == 12:
                        next_month_start = date(year + 1, 1, 1)
                    else:
                        next_month_start = date(year, mes_geracao + 1, 1)
                    month_end = next_month_start - timedelta(days=1)

                    # Se a recorrência começa depois do fim do mês visualizado, pular
                    if rec.start_date and rec.start_date > month_end:
                        continue
                    # Se a recorrência termina antes do início do mês visualizado, pular
                    if rec.end_date and rec.end_date < month_start:
                        continue
                    
                    # Verificar se já existe um lançamento para esta recorrência neste mês/ano
                    existing_entry = db.query(FinanceEntry).filter(
                        FinanceEntry.recurrence_id == rec.id,
                        extract('month', FinanceEntry.date) == mes_geracao,
                        extract('year', FinanceEntry.date) == year
                    ).first()

                    if not existing_entry:
                        # Determinar o dia do lançamento (não pode passar do fim do mês)
                        day = min(rec.day_of_month, month_end.day)
                        entry_date = date(year, mes_geracao, day)
                        
                        entry = FinanceEntry(
                            family_id=fid,
                            category_id=rec.category_id,
                            description=f"[RECORRENTE] {rec.description}",
                            amount=rec.amount,
                            date=entry_date,
                            type=rec.type,
                            is_paid=False,
                            recurrence_id=rec.id,
                            created_by_id=current_user.id,
                            created_at=now_dt,
                            updated_at=now_dt
                        )
                        db.add(entry)
                        # Atualizar a data de última geração para fins de auditoria/histórico
                        rec.last_generated_date = now_dt.date()
                db.commit()
            except Exception as e:
                db.rollback()
                import logging
                logging.error(f"Erro na auto-geração de recorrências: {e}")

    # Receitas do período (mês ou ano todo)
    income_query = db.query(func.sum(FinanceEntry.amount)).filter(
        FinanceEntry.family_id.in_(f_ids),
        FinanceEntry.type == 'INCOME',
        FinanceEntry.is_paid == True,
        extract('year', FinanceEntry.date) == year
    )
    if month:
        income_query = income_query.filter(extract('month', FinanceEntry.date) == month)
    income = income_query.scalar() or Decimal('0.00')
    
    # Despesas do período
    expense_query = db.query(func.sum(FinanceEntry.amount)).filter(
        FinanceEntry.family_id.in_(f_ids),
        FinanceEntry.type == 'EXPENSE',
        FinanceEntry.is_paid == True,
        extract('year', FinanceEntry.date) == year
    )
    if month:
        expense_query = expense_query.filter(extract('month', FinanceEntry.date) == month)
    expense = expense_query.scalar() or Decimal('0.00')
    
    # Saldo acumulado (período anterior)
    if month:
        prev_month = month - 1 if month > 1 else 12
        prev_year = year if month > 1 else year - 1
        
        prev_income = db.query(func.sum(FinanceEntry.amount)).filter(
            FinanceEntry.family_id.in_(f_ids),
            FinanceEntry.type == 'INCOME',
            FinanceEntry.is_paid == True,
            extract('month', FinanceEntry.date) == prev_month,
            extract('year', FinanceEntry.date) == prev_year
        ).scalar() or Decimal('0.00')
        
        prev_expense = db.query(func.sum(FinanceEntry.amount)).filter(
            FinanceEntry.family_id.in_(f_ids),
            FinanceEntry.type == 'EXPENSE',
            FinanceEntry.is_paid == True,
            extract('month', FinanceEntry.date) == prev_month,
            extract('year', FinanceEntry.date) == prev_year
        ).scalar() or Decimal('0.00')
    else:
        # Se for o ano todo, comparar com o ano anterior
        prev_year = year - 1
        prev_income = db.query(func.sum(FinanceEntry.amount)).filter(
            FinanceEntry.family_id.in_(f_ids),
            FinanceEntry.type == 'INCOME',
            FinanceEntry.is_paid == True,
            extract('year', FinanceEntry.date) == prev_year
        ).scalar() or Decimal('0.00')
        prev_expense = db.query(func.sum(FinanceEntry.amount)).filter(
            FinanceEntry.family_id.in_(f_ids),
            FinanceEntry.type == 'EXPENSE',
            FinanceEntry.is_paid == True,
            extract('year', FinanceEntry.date) == prev_year
        ).scalar() or Decimal('0.00')
    
    # Estatísticas por categoria (Despesas) — inclui category_id para drill-down no frontend
    cat_query = db.query(
        FinanceCategory.id,
        FinanceCategory.name,
        func.sum(FinanceEntry.amount).label('total'),
        FinanceCategory.color,
    ).join(FinanceEntry, FinanceEntry.category_id == FinanceCategory.id).filter(
        FinanceEntry.family_id.in_(f_ids),
        FinanceEntry.type == 'EXPENSE',
        FinanceEntry.is_paid == True,
        extract('year', FinanceEntry.date) == year
    )
    if month:
        cat_query = cat_query.filter(extract('month', FinanceEntry.date) == month)
    
    cat_stats = cat_query.group_by(FinanceCategory.id, FinanceCategory.name, FinanceCategory.color).all()

    income_cat_query = db.query(
        FinanceCategory.id,
        FinanceCategory.name,
        func.sum(FinanceEntry.amount).label('total'),
        FinanceCategory.color,
    ).join(FinanceEntry, FinanceEntry.category_id == FinanceCategory.id).filter(
        FinanceEntry.family_id.in_(f_ids),
        FinanceEntry.type == 'INCOME',
        FinanceEntry.is_paid == True,
        extract('year', FinanceEntry.date) == year
    )
    if month:
        income_cat_query = income_cat_query.filter(extract('month', FinanceEntry.date) == month)

    income_cat_stats = income_cat_query.group_by(FinanceCategory.id, FinanceCategory.name, FinanceCategory.color).all()

    # Dados mensais para gráfico de evolução (ano todo)
    monthly_data = None
    if not month:
        m_income = db.query(
            extract('month', FinanceEntry.date).label('month'),
            func.sum(FinanceEntry.amount).label('total')
        ).filter(
            FinanceEntry.family_id.in_(f_ids),
            FinanceEntry.type == 'INCOME',
            FinanceEntry.is_paid == True,
            extract('year', FinanceEntry.date) == year
        ).group_by(extract('month', FinanceEntry.date)).all()

        m_expense = db.query(
            extract('month', FinanceEntry.date).label('month'),
            func.sum(FinanceEntry.amount).label('total')
        ).filter(
            FinanceEntry.family_id.in_(f_ids),
            FinanceEntry.type == 'EXPENSE',
            FinanceEntry.is_paid == True,
            extract('year', FinanceEntry.date) == year
        ).group_by(extract('month', FinanceEntry.date)).all()

        # Mesclar resultados mensais (1-12)
        m_dict = {i: {"month": i, "income": Decimal('0.00'), "expense": Decimal('0.00')} for i in range(1, 13)}
        for m, total in m_income:
            m_dict[int(m)]["income"] = total
        for m, total in m_expense:
            m_dict[int(m)]["expense"] = total
        
        monthly_data = list(m_dict.values())

    return {
        "month_income": income,
        "month_expense": expense,
        "month_balance": income - expense,
        "previous_month_balance": prev_income - prev_expense,
        "expenses_by_category": [
            {"category_id": int(cid), "category_name": name, "amount": total, "color": color}
            for cid, name, total, color in cat_stats
        ],
        "incomes_by_category": [
            {"category_id": int(cid), "category_name": name, "amount": total, "color": color}
            for cid, name, total, color in income_cat_stats
        ],
        "monthly_data": monthly_data
    }

# ----- BULK GENERATE FROM RECURRENCES -----

@router.post("/generate-recurrences")
async def generate_monthly_recurrences(
    month: Optional[int] = Query(None),
    year: Optional[int] = Query(None),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    family_id: Optional[int] = Depends(get_current_family)
):
    """Gera lançamentos para um mês específico ou para o ano inteiro"""
    today = date.today()
    if year is None:
        year = today.year

    try:
        months_to_process = resolve_months_to_process(month)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))
    
    query = db.query(FinanceRecurrence).filter(
        FinanceRecurrence.is_active == True
    )
    
    if (current_user.is_superuser or current_user.is_staff) and family_id is None:
        from app.api.deps import get_user_family_ids
        family_ids = get_user_family_ids(current_user, db)
        query = query.filter(FinanceRecurrence.family_id.in_(family_ids))
    elif family_id:
        query = query.filter(FinanceRecurrence.family_id == family_id)
    else:
        return {"message": "Nenhuma família especificada."}
        
    recurrences = query.all()
    
    generated_count = 0

    for m in months_to_process:
        for rec in recurrences:
            # Usar o mês/ano solicitado
            month_start = date(year, m, 1)
            if m == 12:
                next_month_start = date(year + 1, 1, 1)
            else:
                next_month_start = date(year, m + 1, 1)
            month_end = next_month_start - timedelta(days=1)

            # Verificar vigência
            if rec.start_date and rec.start_date > month_end:
                continue
            if rec.end_date and rec.end_date < month_start:
                continue
                
            # Verificar duplicatas
            existing = db.query(FinanceEntry).filter(
                FinanceEntry.recurrence_id == rec.id,
                extract('month', FinanceEntry.date) == m,
                extract('year', FinanceEntry.date) == year
            ).first()

            if existing:
                continue
                
            # Criar lançamento
            day = min(rec.day_of_month, month_end.day)
            entry_date = date(year, m, day)
            
            entry = FinanceEntry(
                family_id=rec.family_id,
                category_id=rec.category_id,
                description=f"[RECORRENTE] {rec.description}",
                amount=rec.amount,
                date=entry_date,
                type=rec.type,
                is_paid=False,
                recurrence_id=rec.id,
                created_by_id=current_user.id,
                created_at=datetime.now(),
                updated_at=datetime.now()
            )
            db.add(entry)
            rec.last_generated_date = today
            generated_count += 1
        
    db.commit()
    return {"message": f"Gerados {generated_count} lançamentos recorrentes."}
