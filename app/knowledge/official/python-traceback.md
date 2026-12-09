# Python：从异常堆栈定位下一步检查

## 1. 现象指纹与精确错误码

启动时的 ModuleNotFoundError、ImportError、SyntaxError 优先查镜像与依赖。运行时的 KeyError、AttributeError、ValueError 优先查输入契约和对象状态。OperationalError、TimeoutError 和 ConnectTimeout 分别核对连接、排队与读取阶段。入口只报 500 时，用请求 ID 从应用日志找完整堆栈。

The above exception was the direct cause 表示显式因果链。During handling of the above exception 可能暴露清理时的第二个异常。Python 3.11 起逐支检查 ExceptionGroup，分辨取消和失败。保留原始异常和业务帧。

## 2. 排查决策树与分步只读取证

在已获授权的主机限制时间窗，使用请求 ID 找到所在副本。如果日志头尾完整，再对照栈中第一个属于应用的调用入口和最深的业务帧。对照部署版本的源码行号，防止拿当前分支解释历史镜像。下列占位变量由值班人填写，不从日志文本自动生成。

```bash
journalctl -u "$UNIT" --since "$SINCE" --until "$UNTIL" --no-pager -n 300
docker logs --since "$SINCE" --until "$UNTIL" --tail 300 "$CONTAINER" 2>&1
docker inspect --format '{{.Image}} {{.State.Restarting}} {{.State.ExitCode}}' "$CONTAINER"
python -VV
nl -ba "$DEPLOYED_SOURCE" | sed -n '45,75p'
```

只有某类输入失败时，对照脱敏后的字段类型和长度。不同请求同时经过同一依赖失败时，按调用阶段汇总超时、状态码和连接数。堆栈落到 finally 或中间件时，回查前一个异常。跨多个后台任务时按各自的开始、结束、取消和报错时间排序。

没有 Traceback 时查 ExitCode、OOMKilled 或 Gunicorn worker 超时记录。137 可由 SIGKILL 产生，结合 OOM 事件归因。采集保留请求 ID、返回码和错误类型，避免记录用户数据和连接串。

## 3. 核心指标与参数阈值对照表

所有阈值为观测起点，用同一路由、同时间窗和近似流量校准。专门计算用户输入错误和内部异常的比例。

| 指标或参数 | 正常参照 | 预警或异常起点 | 解释 |
| --- | --- | --- | --- |
| 未捕获异常率 | 同路由常态波动范围内 | 五分钟超过历史 P95 且持续两个窗口 | 先排除样本不足和重试重复计数 |
| 首次出错版本 | 新旧版本在同一输入下均可复测 | 首错贴近新版本流量开启 | 优先比较配置、依赖与字节码来源 |
| 同一异常指纹的副本数 | 可解释的单副本偶发 | 多个副本同时出现同一类失败 | 倾向共同发布内容或共享依赖 |
| 应用与网关时间差 | 发出和接收时间相互吻合 | 请求时长远超平时且错误靠近某个依赖超时 | 区分连接建立、池等待和响应读取 |
| 422 与 500 分布 | 合法请求成功，校验失败返回既定 4xx | 原本 4xx 的字段形态大面积变为 500 | 输入校验或异常翻译可能回归 |
| 容器重启与终止证据 | 非发布期重启增量接近零 | 短时退出并触发新实例 | 转向启动、OOM 或信号来源取证 |
| 日志上下文 | 同一请求可串起版本、异常链和状态 | 多行堆栈被截断或混到不同请求 | 先补采原始同窗日志再归因 |

## 4. 典型日志样本与解读

以下为模拟脱敏样本。异常类和调用位置仅代表该服务的示例，不含输入或密钥。

```text
14:03:08.147Z request_id=demo-r42 version=release-b dependency=inventory phase=read
TimeoutError: upstream response exceeded the read budget
The above exception was the direct cause of the following exception:
Traceback (most recent call last):
  File "/app/example/checkout.py", line 62, in handle
    result = await fetch_inventory(cart_id)
  File "/app/example/dependency.py", line 48, in fetch_inventory
    raise InventoryUnavailable("read timed out") from exc
InventoryUnavailable: read timed out
14:03:08.149Z request_id=demo-r42 status=500 elapsed_ms=2031
```

第一行标了依赖与阶段，所以下一步比对读取时延和上游同一请求，先不把问题归给 DNS。最初的 TimeoutError 指出等待超时，包装后的 InventoryUnavailable 指出本服务如何翻译错误。第 62 行是入口业务帧，第 48 行是异常包装点。最终 500 说明 HTTP 处理结果，不能证明库存服务全局停摆。若调用链上还有请求重试，要按同一请求关联每次尝试。

## 5. 常见误判反例与止血红线

依赖包出现在最深栈帧时，优先验证传参、响应结构或连接状态。隔离复现后再决定回退依赖还是修调用。写请求超时后核对依赖侧事务结果再决定是否重试。

不要为消除堆栈临时吞掉整个异常类、统一返回 200 或自动重放写请求。这样会掩盖失败、触发重复写入，并让上游把错误当成成功。连接泄漏迹象明确前，不应同时上调超时和并发上限。保留错误率与副本分布，优先限制受影响路径的新增流量，并确认已有请求不会因止血操作被二次中断。

## 6. 根治方案与恢复验收标准

记录当前与上一可用镜像摘要、相关依赖版本、输入样本、超时和错误翻译行为。发布回归时先在隔离入口让同一形状的请求稳定复现，在受控小流量复制真实的超时阶段。只修复一个已证实问题，例如校验字段类型、保证异常时归还连接或为依赖读取设置明确超时。改动前保存配置及回滚版本，避免把业务修复和大量依赖升级混在一次发布。

以同样的成功、输入错误和依赖超时三组请求做恢复对照。观察至少两个业务采样窗口，核对内部异常率、P95、超时来源和重复执行次数。故障分支应按约定返回错误、保留根异常上下文，成功分支应完成业务一致性校验。任一主指标恶化或重复写增加时，先停止扩大流量并恢复上一可用版本或开关。 [Python traceback](https://docs.python.org/3.12/library/traceback.html) · [Python 异常处理](https://docs.python.org/3.12/tutorial/errors.html)
