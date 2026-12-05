"""站点告警通知。"""

from abc import ABC, abstractmethod


class BaseNotifier(ABC):
    @abstractmethod
    async def send(self, tenant_id, subject, body):
        ...

    async def send_incident_alert(self, tenant_id, subject, body):
        return await self.send(tenant_id, "站点告警 " + subject, body)

    async def send_approval_request(self, tenant_id, subject, body):
        return await self.send(tenant_id, "待审批 " + subject, body)

    async def send_resolution_report(self, tenant_id, subject, body):
        return await self.send(tenant_id, "处置结果 " + subject, body)
