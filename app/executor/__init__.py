"""控制面调用节点能力的接口。"""

from abc import ABC, abstractmethod


class NodeUnavailable(RuntimeError):
    pass


class NodeExecutor(ABC):
    @abstractmethod
    async def execute_readonly(self, tenant_id, site_id, action, params):
        ...

    @abstractmethod
    async def execute_remediation(self, tenant_id, site_id, action, params, approval):
        ...
