# Gunicorn：预加载后跨进程复用连接与锁排查

## 1. 现象指纹与精确错误码

滚动替换后出现跨 worker 的偶发 SSL 错误、连接关闭和锁等待时，核对 --preload。预加载使 master 在 fork 前导入应用。已建立的数据库、HTTP 连接以及正在持有的锁与线程都具有进程归属。

SSL: DECRYPTION_FAILED_OR_BAD_RECORD_MAC、server closed the connection unexpectedly、checkout timeout、WORKER TIMEOUT 都是线索。结合连接创建时间、PID 与 socket 或数据库后端会话归因。监听 socket 被 worker 正常继承，应先识别连接用途。

## 2. 排查决策树与分步只读取证

先核对发布记录的 preload_app、worker 类别、worker 退出和启动日志。观察 master 及两个出现异常的子进程，不显示进程环境和完整参数。示例命令仅用于获授权实例，只查看要核对的 FD 和已确认的数据库会话。

```bash
ps -p "$MASTER_PID" -o pid,ppid,lstart,comm
ps --ppid "$MASTER_PID" -o pid,ppid,lstart,stat,comm
readlink "/proc/$WORKER_PID/fd/$DATABASE_FD"
ss -tnp state established
journalctl -u "$UNIT" --since "$SINCE" --until "$UNTIL" --no-pager -n 300
```

```sql
SELECT pid, application_name, backend_start, state, wait_event_type, wait_event
FROM pg_stat_activity
WHERE datname = current_database()
  AND application_name = 'example_app'
ORDER BY backend_start
LIMIT 40;
```

用现有诊断字段连接创建 PID、checkout PID、数据库后端 PID 三者。若同一数据库 socket 跨 worker 使用，或创建 PID 为 master，查导入阶段的健康探针、预热查询和后台线程。FD 序号或相同的远端端口只能辅助，核对 socket inode 和连接身份。记录时避免携带 DSN。

worker 连接彼此独立且出现全库排队时，转查数据库容量和长事务。新 worker 在首条日志前卡住时，查 fork 前的后台线程和锁。保留同版本冷启动与替换后的 PID 轨迹，用单副本对照预加载和独立初始化。

## 3. 核心指标与参数阈值对照表

以每个 worker 的稳态为参照，对照同一镜像与连接池配额。在看似低流量的冷启动也要采两个阶段。

| 指标或参数 | 正常参照 | 预警或异常起点 | 风险含义 |
| --- | --- | --- | --- |
| checkout PID 与连接创建 PID | 活动连接归属当前 worker | 连接仍归属 master 或其他 worker | 上游协议状态和连接对象可能跨进程复用 |
| worker 启动至就绪时长 | 接近该镜像的冷启基线 | 仅开启 preload 时长尾明显增长 | 导入时资源初始化或锁继承 |
| SSL 记录错误与断连 | 单点错误可按网络路径解释 | 新 worker 中重复出现且集中于首次访问 | 需比对连接文件描述符及后端会话 |
| 数据库实际连接数 | 在 worker 数与池容量预算内 | 接近服务端上限或超出上线预算 | 关闭 preload 后每进程池开销会增加 |
| worker 重启和 WORKER TIMEOUT | 按计划滚动，稳定工作期接近零 | 启动窗连续重启或同类请求跨 PID 失败 | 检查停顿、进程锁和连接初始化 |
| 证据采样的 FD | 区分监听、标准流和已连接 socket | 同一个数据库 socket inode 跨 worker 同时活动 | 确认共享的是已建立的数据库连接 |

## 4. 典型日志样本与解读

以下 PID、后端编号与异常链均为模拟值。只看到 SSL 错误不足以得出共享连接结论。

```text
12:45:01.041Z master=3000 preload=on event=pool_connect created_pid=3000 backend_pid=8921
12:45:02.132Z worker=3011 event=checkout created_pid=3000 backend_pid=8921
12:45:02.137Z worker=3012 event=checkout created_pid=3000 backend_pid=8921
12:45:02.201Z worker=3012 ssl.SSLError: [SSL: DECRYPTION_FAILED_OR_BAD_RECORD_MAC] decryption failed or bad record mac
12:45:32.428Z master=3000 [CRITICAL] WORKER TIMEOUT (pid:3011)
```

第一行说明物理连接已经在 master 打开，两个 worker 随后报告同一个后端连接，形成比错误字符串更有力的归属证据。SSL 报错与此相符，仍需核对实际连接而不是重复编号。最后一行只表明 worker 沉默超时。需要结合其等待位置区分继承的锁、阻塞读取和数据库池排队。

## 5. 常见误判反例与止血红线

只读模型和配置可正常预加载。要证明共享数据库连接，需要已连接 socket 和创建 PID。完全独立的 worker 也可能因连接预算过小而耗尽共享数据库。

禁止全量终止 worker 后同时重建连接池，会中断事务并产生重连尖峰。子进程应隔离父进程仍在用的连接。采集只记连接身份和时序。

## 6. 根治方案与恢复验收标准

记录 preload、worker 数、池限额和峰值连接。把网络客户端和后台线程移到 worker 生命周期或 post_fork，将请求 Session 限于进程内部。SQLAlchemy 1.4.33 起可用 dispose(close=False) 在子进程更换继承的 Engine 池。已借出的 Connection 和会话应重新建立。先在单副本对照，并重算内存和连接预算。

恢复验收至少覆盖一次冷启动和一次 worker 替换。在相同请求并发下，逐 PID 确认只使用本进程创建的连接，SSL、池超时和退出回到基线，数据库连接总数仍在配额内。若连接总量或内存上涨到警戒线，恢复前一可用构建或缩小试验流量，再调平 worker 数与池大小。 [Gunicorn 预加载配置](https://gunicorn.org/reference/settings/#preload-app) · [SQLAlchemy 多进程连接池](https://docs.sqlalchemy.org/en/20/core/pooling.html#using-connection-pools-with-multiprocessing-or-os-fork)
