"""Unit tests that run without a database (the DB pool is only opened at startup)."""
import os

os.environ.setdefault("DATABASE_URL", "postgresql://unused:unused@localhost:1/unused")

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from pydantic import ValidationError  # noqa: E402

from src.main import Transfer, app  # noqa: E402

client = TestClient(app)  # not used as a context manager, so startup (DB) does not run


def test_health():
    assert client.get("/health").json() == {"status": "ok"}


def test_metrics_exposed():
    assert "http_requests_total" in client.get("/metrics").text


@pytest.mark.parametrize("amount", [0, -5, "abc"])
def test_transfer_rejects_bad_amounts(amount):
    with pytest.raises(ValidationError):
        Transfer(from_user_id=1, to_user_id=2, amount=amount, reference="r1")


def test_transfer_accepts_valid_amount():
    t = Transfer(from_user_id=1, to_user_id=2, amount="10.50", reference="r1")
    assert str(t.amount) == "10.50"
