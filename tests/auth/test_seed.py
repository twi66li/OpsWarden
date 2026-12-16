from sqlalchemy.orm import Session

from app.db.base import Base, _make_engine
from app.db.models import User
from scripts import seed


def test_deployment_seed_does_not_create_accounts(monkeypatch):
    engine = _make_engine("sqlite:///:memory:")
    Base.metadata.create_all(engine)

    def ingest(db, container, doc):
        db.add(doc)
        db.commit()
        return 0

    monkeypatch.setattr(seed.kb_service, "ingest_document", ingest)
    with Session(engine) as db:
        seed.seed_all(db, None)
        users = db.query(User).all()
        assert not users
    engine.dispose()
