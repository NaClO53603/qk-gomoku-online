/*
 * Netlify Server 入口（Early Access，长驻 Node 进程）。
 * 复用本地联机服务器的同一份 HTTP + WebSocket 实现，只是不自行 listen；
 * Netlify 设置 PORT 并监听即可。静态页面也由这个服务器直接返回。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOnlineServer } from '../../online/server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const runtime = createOnlineServer({
  publicDir: path.resolve(here, '..', '..', 'online', 'public'),
});

export default runtime.server;
