"""公开演示项目的合成运维记录。时间按北京时间编写，人物和观测数据均为虚构。"""

from typing import NamedTuple


class Turn(NamedTuple):
    asked_at: str
    answered_at: str
    question: str
    answer: str


class Review(NamedTuple):
    requested_at: str
    requester: str
    status: str
    decided_at: str | None
    reviewer: str
    comment: str


class Incident(NamedTuple):
    key: str
    title: str
    endpoint: str
    evidence: str
    follow_up: str
    review: Review
    turns: tuple[Turn, ...]
    verification: str = ""
    site_id: str = "visitor-example-site"
    severity: str = "P2"
    impact: str = ""
    change_window: str = ""
    rollback: str = ""
    acceptance: str = ""


INCIDENTS = (
    Incident(
        "ridge-checkout",
        "晚高峰结算等待数据库连接",
        "/orders/checkout",
        "20:13 商品页 P95 118ms；结算 P95 2410ms（640 次请求）\n"
        "20:14 checkout-api pool.checked_out=20/20 pool.wait_p95_ms=1860 sql_p95_ms=34",
        "把库存报价的外部调用移到事务外，缩短连接占用时间。",
        Review("11-28 20:22", "林悦", "approved", "11-28 20:26", "周宁", "先在一组结算实例发布，对照相同流量窗口。"),
        (
            Turn(
                "11-28 20:13",
                "11-28 20:14",
                "商品页打开正常，提交露营装备订单却要两三秒，是数据库慢了吗？",
                "商品页 P95 为 118ms，结算为 2410ms。先拆开取连接和执行 SQL 的时间。",
            ),
            Turn(
                "11-28 20:18",
                "11-28 20:19",
                "20 个连接都被占用，SQL P95 只有 34ms，事务里还在等外部库存报价。",
                "取连接 P95 达到 1860ms。把等待库存报价移到事务外，完成后再开启写订单事务。",
            ),
            Turn(
                "11-28 20:49",
                "11-28 20:50",
                "灰度已放量，新的十分钟窗口有 652 次结算。",
                "结算 P95 降至 286ms，取连接 P95 为 21ms，未出现重复订单。值班人确认本次变更生效。",
            ),
        ),
        verification="20:39–20:49 checkout n=652 p95_ms=286 pool_wait_p95_ms=21 duplicate_orders=0",
        impact="晚高峰结算变慢，商品浏览和购物车正常。",
        change_window="11 月 28 日 20:30 灰度",
        rollback="撤回结算服务本次发布。",
        acceptance="同流量窗口结算 P95 低于 400ms，重复订单为零。",
    ),
    Incident(
        "ledger-export",
        "小额对账单排队八分钟",
        "/reports/export",
        "09:07:03 job=R1738 rows=218 queued\n09:15:10 job=R1738 started wait_s=487\n"
        "09:15:16 job=R1738 completed run_s=6；6 个执行槽均被跨月报表占用",
        "按行数拆分长短任务队列，保留大文件的最低并发。",
        Review("12-01 09:31", "林岚", "pending", None, "", "待补大文件等待时间分位数。"),
        (
            Turn(
                "12-01 09:15",
                "12-01 09:16",
                "门店导出 218 行账单等了八分钟，收银和对账页面都能用。",
                "查这笔任务入队、开始和文件生成的时间，先分清排队和执行耗时。",
            ),
            Turn(
                "12-01 09:20",
                "12-01 09:21",
                "R1738 排队 487 秒，生成文件 6 秒。同一队列前面有六份跨月报表。",
                "六个执行槽被长任务占满，短任务的瓶颈在排队。分队列前先核对大小文件的等待分布。",
            ),
            Turn(
                "12-01 09:30",
                "12-01 09:32",
                "先开变更评审，月底的大文件也得按时出账。",
                "已记录分队列方案，待审批。验收同时看小文件等待 P95 和大文件积压数。",
            ),
        ),
        site_id="visitor-demo-site-billing",
        impact="门店下载小对账单延迟，账务金额未受影响。",
        change_window="补齐大文件容量数据后排期。",
        rollback="恢复原队列并让在途任务完成。",
        acceptance="短任务等待下降且大文件无持续积压。",
    ),
    Incident(
        "help-index",
        "新版保修条款搜不到",
        "/search",
        "14:05 GET /articles/warranty-2027 HTTP/1.1 200 cms_revision=184\n"
        "14:06 GET /search?q=延保登记 HTTP/1.1 200 hits=0 index_revision=183",
        "重放漏消费的发布通知，校验索引版本与文档发布版本。",
        Review("12-02 14:12", "许澄", "approved", "12-02 14:15", "沈禾", "仅补索引本次发布的 12 篇文章。"),
        (
            Turn(
                "12-02 14:06",
                "12-02 14:07",
                "客服能打开新版保修条款的直链，但用户搜索“延保登记”是空的。",
                "首页和文章都返回 200。用同一关键词比对内容系统的发布版本和搜索索引版本。",
            ),
            Turn(
                "12-02 14:10",
                "12-02 14:11",
                "内容系统是 184，索引还在 183。发布通知里有 12 篇文章没收到消费确认。",
                "补发这 12 篇文章的索引任务即可。等索引追平后复测延保、安装和不应命中的对照词。",
            ),
            Turn(
                "12-02 14:24",
                "12-02 14:25",
                "索引已经到 184，客服复查了三个关键词。",
                "延保登记命中 2 篇，壁挂安装命中 3 篇，无关词仍是 0 篇。搜索结果与文章直链一致。",
            ),
        ),
        verification="14:24 index_revision=184；延保登记 hits=2；壁挂安装 hits=3；无关词 hits=0",
        site_id="visitor-demo-site-help",
        impact="新发布的售后文章可直接访问，但站内搜索漏掉 12 篇。",
        change_window="12 月 2 日 14:16 补索引",
        rollback="恢复上一版索引别名。",
        acceptance="索引追平发布版本，三个对照查询符合预期。",
    ),
)
