# QK五子棋 · 联机双人版

**现在可以玩：** https://qk-gomoku-online.netlify.app

手机、电脑都可以。点开链接就能玩，不用注册，不用安装。

- 创建房间：选「我执黑 / 我执白 / 随机」。
- 把 6 位房间码或邀请链接发给朋友。一房两人。
- 每回合先点空位预选，可点击其他空位改选；再点「确认落子并揭露棋盘」或「确认落子并直接结束回合」。
- 双方都点「再来一局」才会沿用原座位重开。

本仓库是 Netlify Server 部署用的联机服务源码（Node.js + WebSocket）和构建好的单页客户端。
`online/server.mjs` 本地也可独立运行；`netlify/server/` 是 Netlify Server 入口。
离线同屏版成品不在此仓库中。
