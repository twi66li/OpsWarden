"""站点纳管、诊断工单及加密凭据。"""

import sqlalchemy as sa
from alembic import op

revision = "0009"
down_revision = "0008"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("website_profiles", sa.Column("agent_token_hash", sa.String(64)))
    op.add_column("website_profiles", sa.Column("agent_status", sa.String(16), server_default="offline", nullable=False))
    op.add_column("website_profiles", sa.Column("last_heartbeat_at", sa.DateTime()))
    op.create_table(
        "encrypted_credentials",
        sa.Column("tenant_id", sa.String(64), sa.ForeignKey("tenants.id"), primary_key=True),
        sa.Column("kind", sa.String(24), primary_key=True),
        sa.Column("scope", sa.String(64), primary_key=True),
        sa.Column("ciphertext", sa.LargeBinary(), nullable=False),
        sa.Column("nonce", sa.LargeBinary(), nullable=False),
        sa.Column("wrapped_key", sa.LargeBinary(), nullable=False),
        sa.Column("key_version", sa.Integer(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
    )
    op.create_table(
        "site_topologies",
        sa.Column("site_id", sa.String(64), sa.ForeignKey("website_profiles.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("tenant_id", sa.String(64), sa.ForeignKey("tenants.id"), nullable=False),
        sa.Column("state_hash", sa.String(80), nullable=False),
        sa.Column("data", sa.JSON(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
    )
    op.create_index("ix_site_topologies_tenant_id", "site_topologies", ["tenant_id"])
    op.create_table(
        "incidents",
        sa.Column("id", sa.String(64), primary_key=True),
        sa.Column("tenant_id", sa.String(64), sa.ForeignKey("tenants.id"), nullable=False),
        sa.Column("site_id", sa.String(64), sa.ForeignKey("website_profiles.id"), nullable=False),
        sa.Column("case_id", sa.String(64), sa.ForeignKey("support_cases.session_id")),
        sa.Column("fingerprint", sa.String(96), nullable=False),
        sa.Column("kind", sa.String(32), nullable=False),
        sa.Column("severity", sa.String(8), nullable=False),
        sa.Column("status", sa.String(24), nullable=False),
        sa.Column("data", sa.JSON(), nullable=False),
        sa.Column("opened_at", sa.DateTime(), nullable=False),
        sa.Column("resolved_at", sa.DateTime()),
    )
    op.create_index("ix_incidents_site_status", "incidents", ["tenant_id", "site_id", "status"])
    op.create_table(
        "approval_tickets",
        sa.Column("id", sa.String(64), primary_key=True),
        sa.Column("tenant_id", sa.String(64), sa.ForeignKey("tenants.id"), nullable=False),
        sa.Column("incident_id", sa.String(64), sa.ForeignKey("incidents.id"), nullable=False),
        sa.Column("thread_id", sa.String(64), nullable=False, unique=True),
        sa.Column("action", sa.String(32), nullable=False),
        sa.Column("params", sa.JSON(), nullable=False),
        sa.Column("expected_state_hash", sa.String(80), nullable=False),
        sa.Column("status", sa.String(24), nullable=False),
        sa.Column("decided_by", sa.String(64)),
        sa.Column("expires_at", sa.DateTime(), nullable=False),
        sa.Column("result", sa.JSON(), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
    )
    op.create_index("ix_approval_tickets_tenant_incident", "approval_tickets", ["tenant_id", "incident_id"], unique=True)


def downgrade():
    for name in ("approval_tickets", "incidents", "site_topologies", "encrypted_credentials"):
        op.drop_table(name)
    for name in ("last_heartbeat_at", "agent_status", "agent_token_hash"):
        op.drop_column("website_profiles", name)
