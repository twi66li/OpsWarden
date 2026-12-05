"""租户级运维急停与模型限额。"""

import sqlalchemy as sa
from alembic import op

revision = "0012"
down_revision = "0011"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "tenant_settings",
        sa.Column("tenant_id", sa.String(64), sa.ForeignKey("tenants.id"), primary_key=True),
        sa.Column("global_readonly", sa.Boolean(), nullable=False),
        sa.Column("daily_token_limit", sa.Integer(), nullable=False),
        sa.Column("max_diagnosis_rounds", sa.Integer(), nullable=False),
    )


def downgrade():
    op.drop_table("tenant_settings")
