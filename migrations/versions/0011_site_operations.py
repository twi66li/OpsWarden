"""站点历史观测、告警规则和运维任务。"""

import sqlalchemy as sa
from alembic import op

revision = "0011"
down_revision = "0010"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "site_observations",
        sa.Column("site_id", sa.String(64), sa.ForeignKey("website_profiles.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("id", sa.String(64), primary_key=True),
        sa.Column("kind", sa.String(12), nullable=False),
        sa.Column("source", sa.String(128), nullable=False),
        sa.Column("at", sa.DateTime(), nullable=False),
        sa.Column("path", sa.String(512), nullable=False),
        sa.Column("status", sa.Integer(), nullable=True),
        sa.Column("elapsed_ms", sa.Float(), nullable=True),
        sa.Column("text", sa.Text(), nullable=False),
        sa.Column("data", sa.JSON(), nullable=False),
    )
    op.create_index("ix_site_observations_time", "site_observations", ["site_id", "kind", "at"])
    op.create_index("ix_site_observations_route", "site_observations", ["site_id", "path", "at"])
    op.create_table(
        "site_alert_rules",
        sa.Column("id", sa.String(64), primary_key=True),
        sa.Column("site_id", sa.String(64), sa.ForeignKey("website_profiles.id", ondelete="CASCADE"), nullable=False),
        sa.Column("enabled", sa.Boolean(), nullable=False),
        sa.Column("data", sa.JSON(), nullable=False),
        sa.Column("last_evaluated_at", sa.DateTime(), nullable=True),
    )
    op.create_index("ix_site_alert_rules_site_id", "site_alert_rules", ["site_id"])
    op.create_table(
        "site_schedules",
        sa.Column("id", sa.String(64), primary_key=True),
        sa.Column("site_id", sa.String(64), sa.ForeignKey("website_profiles.id", ondelete="CASCADE"), nullable=False),
        sa.Column("next_at", sa.DateTime(), nullable=True),
        sa.Column("data", sa.JSON(), nullable=False),
    )
    op.create_index("ix_site_schedules_site_id", "site_schedules", ["site_id"])
    op.create_index("ix_site_schedules_next_at", "site_schedules", ["next_at"])
    op.create_table(
        "site_operation_runs",
        sa.Column("id", sa.String(64), primary_key=True),
        sa.Column("site_id", sa.String(64), sa.ForeignKey("website_profiles.id", ondelete="CASCADE"), nullable=False),
        sa.Column("schedule_id", sa.String(64), sa.ForeignKey("site_schedules.id"), nullable=True),
        sa.Column("scheduled_at", sa.DateTime(), nullable=False),
        sa.Column("started_at", sa.DateTime(), nullable=True),
        sa.Column("finished_at", sa.DateTime(), nullable=True),
        sa.Column("status", sa.String(16), nullable=False),
        sa.Column("data", sa.JSON(), nullable=False),
        sa.Column("result", sa.JSON(), nullable=False),
    )
    op.create_index("ix_site_operation_runs_due", "site_operation_runs", ["status", "scheduled_at"])
    op.create_index("ix_site_operation_runs_site", "site_operation_runs", ["site_id", "scheduled_at"])
    op.create_index("ix_site_operation_runs_occurrence", "site_operation_runs", ["schedule_id", "scheduled_at"], unique=True)


def downgrade():
    op.drop_table("site_operation_runs")
    op.drop_table("site_schedules")
    op.drop_table("site_alert_rules")
    op.drop_table("site_observations")
