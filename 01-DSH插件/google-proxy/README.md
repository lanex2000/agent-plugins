# @local/dsh-google-proxy

> 仅本机使用:将谷歌域名fetch请求转交本地代理,其余宿主请求直连

## 一句话

只拦截`generativelanguage.googleapis.com`、`www.googleapis.com`、`aiplatform.googleapis.com`三个域名走本地代理,不干扰DeepSeek等其他路由。

## 装法

在桌面端profile中挂载`@local/dsh-google-proxy`,通过`cordis.patch.yml`插入宿主启动链。

## 开关

支持通过环境变量`HTTPS_PROXY`或`HTTP_PROXY`覆盖默认代理地址(`http://127.0.0.1:7890`);禁用插件即通过`ctx.effect`卸载并还原`globalThis.fetch`。

## 判据

运行`node --check lib/index.js`通过语法检查;重启宿主后谷歌路由可正常通信且非谷歌路由直连。

## 踩过

旧版直接用`url.includes`匹配且未透传`Request`对象的`method`/`headers`/`body`/`signal`,现改为`new URL(url).hostname`精确匹配并完整透传请求参数。
