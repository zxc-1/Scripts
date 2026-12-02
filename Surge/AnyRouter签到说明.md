# AnyRouter 自动签到

## 更新与使用

1. 在 Surge 更新 `AnyRouter自动签到.sgmodule` 和远程脚本缓存；本次必须更新模块，抓取地址和请求同步规则都已变化。
2. 启用 HTTPS MITM 并信任证书，在同一设备登录 [AnyRouter](https://anyrouter.top/profile)，然后刷新页面一次。看到“已验证登录”通知后，再手动运行 `AnyRouter_Checkin` 验证。
3. 模块默认每天设备本地时间 `09:30` 运行。是否已签到由服务端 `checked_in_today` 判定，不按设备日期猜测。

旧版 `session` 已不能用于新版网站。旧账号记录会保留并提示重新抓取；每个账号重新登录后单独更新，不会清空其他账号。未登录、验证页、错误响应或身份不一致不会保存成功。

## 登录续期

脚本验证 `POST /api/user/auth/refresh` 的用户 ID、Bearer 令牌、有效期和会话 ID，保存响应 `Set-Cookie` 中的 `new_api_refresh`。定时运行先刷新登录并保存轮换后的 Cookie，再查询签到状态和执行 `/api/user/checkin`。访问令牌只保留在本次运行的内存中。

`ANYROUTER_ACCOUNTS` 使用 version 2，按用户 ID 保存最多 10 个账号。每条记录包含 `refreshToken`、`browserRefreshToken`、`sessionId` 和 `userAgent`。`browserRefreshToken` 记录最后实际发给浏览器的 Cookie；相同会话的日常轮换会静默更新，避免反复通知。

新版服务器会撤销超过宽限期仍被重放的旧刷新 Cookie。模块的 `AnyRouter_RefreshSync` 会在浏览器刷新登录或退出时，把**完整匹配已捕获值**的旧 Cookie 替换成同一会话的最新值；未知 Cookie、其他会话和冲突的会话 ID 原样通过。请求同步与响应抓取都使用完整头模式，保留重复 Cookie/Set-Cookie。

抓取后继续通过同一 Surge 模块访问此登录会话；停用模块或绕过 Surge 使用旧浏览器会话可能导致服务端撤销登录。退出账号、撤销会话或会话自然到期后需要重新登录抓取，脚本不能延长服务端会话的绝对有效期。

使用支持 Web Locks 的新版浏览器，网站会串行刷新登录。在不支持 Web Locks 的环境中，多份刷新响应乱序到达仍可能使本地凭据回退；这种情况可能导致会话失效，需要重新登录抓取。脚本已处理浏览器重复响应晚于定时续期返回的情况，但不保证所有浏览器并发响应顺序。

## 签到与通知

账号按顺序执行，已签到时不重复提交。奖励读取服务端 `quota_awarded`，美元换算使用 `/api/status` 的 `quota_per_unit`。通知包含签到后的剩余额度、已用额度、总额度与多账号合计。额度查询失败会单独报告，保留已确认的签到结果和原始奖励，不编造美元金额。

单次 HTTP 请求超时为 4 秒。已识别的 `acw_sc__v2` 动态验证只在内存中计算并最多重试两次；不执行远端混淆 JavaScript，也不会将 HTTP 200 验证页视为签到成功。网络超时不自动重发刷新或签到 POST。Turnstile、登录过期、验证格式变化和其他服务端拒绝均明确报错。

模块 `timeout=765`：最坏路径按（10 个账号 × 5 个接口调用 + 1 次共享额度配置）× 3 次请求 × 4 秒 = 612 秒，再留 25% 余量。5 次调用包括登录刷新、签到状态、签到、并发签到后的状态确认和额度查询；正常流程更短，完成后立即退出。4 秒和 765 秒为可调整的项目配置，实际仍受设备休眠和系统调度影响。

需要 Surge iOS 5.9+ / Mac 5.5+。刷新 Cookie 仅发送到 `anyrouter.top` 的登录刷新接口；浏览器请求同步仅匹配该站点的刷新/退出接口。API Bearer 不发送到公开的额度配置接口，凭据不发送到第三方。

移除停用账号时，在 Surge 持久化存储 `ANYROUTER_ACCOUNTS` 的 `accounts` 数组中删除对应 ID；清空配置可写入 `{"version":2,"accounts":[]}`。网页退出不会删除本地记录，但会撤销相应服务端会话，后续定时签到会提示登录失效。

仓库模块脚本 URL 使用 `main`；交付目录中的模块锁定已测试的提交。

协议参考：[官网](https://anyrouter.top/profile)、[新版认证与轮换实现](https://github.com/QuantumNous/new-api/blob/5911c8cca84a5efc3b39d63499aaf0116cd061df/service/auth_session.go)、[签到接口](https://github.com/QuantumNous/new-api/blob/5911c8cca84a5efc3b39d63499aaf0116cd061df/web/src/features/profile/api.ts)、[Surge 请求脚本](https://manual.nssurge.com/scripting/http-request.html)、[响应脚本](https://manual.nssurge.com/scripting/http-response.html)、[HTTP API](https://manual.nssurge.com/scripting/api.html)。
