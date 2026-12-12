# astr-memory

> 版本1.1.2(以metadata.yaml为准);现为在役(`WRITE_OFF`默认关),5层无环DAG(零`bind()`/零F821豁免)

## 做什么

AB侧长期记忆件:Markdown记忆库、九分类抽取、关键词注入、频次降权与外发遮蔽。参数单一真源在`memory_const.py`:每九轮抽一次(`EXTRACT_EVERY=9`)、每轮最多注入三条(`MAX_INJECT=3`)、注入总长上限200字(`MAX_CHARS=200`)。

- 装法:把本件目录整体放进宿主`data/plugins/`,点桌面AB图标重启,日志出现`[AstrMemory]`载入行且0 ERROR即生效。副本内不装、不跑,只作改动区。
- 开关:整件关＝把目录移出plugins后重启。配置面为空件(`_conf_schema.json`只有`{}`),抽取频率、上限与命中口径均在`memory_const.py`。
- 停写:`WRITE_OFF`默认假(可写);临时停写设环境变量`AB_MEMORY_WRITE_OFF=1`重启。停写期写入口与抽取全停,`inject`仍只清不注(清掉历史里的【你还记得】块,不动`memory.md`条目)。
- 亲密双态与元设定过滤:经`abshared.intimate_phase`识别活跃双态(`intimate`/`afterglow`),`intimate_phase != 'off'`期间暂停注入与抽取;元设定过滤用精准词表与词边界正则,避免误杀英文词。

## 入口

- 插件入口`AstrMemory`(`main.py`);职责分层为5层无环DAG:`memory_const`→`memory_store`→`memory_select`/`memory_extract`/`memory_pack`→`main`
- 数据落点:`data/memory.md`(上限768条,只增不删)、`data/usage.jsonl`(写入流水,带体积/行数截断)、`data/usage_counts.json`/`data/usage_keys.json`(计数对账)、`data/stale.json`(降权时刻)、`data/assertions.jsonl`(溯源侧车)

| 件 | 作用 |
| --- | --- |
| `main.py` | 插件类、事件钩子、`/mem`手动命令与`terminate`卸载清理 |
| `memory_const.py` | 常量、上限、提示词、全部正则与公共纯函数(`_DATE_STAMP_RE`/`extract_terms`,不import本包其他业务模块) |
| `memory_store.py` | `memory.md`与5侧车(`_JsonSidecar`)读写、单一写事务`commit_facts`(先原子落`memory.md`再追`assertions.jsonl`)、`/mem compact`同步压缩侧车与双版本戳 |
| `memory_select.py` | 关键词选条、`MemoCache(64)`真LRU短追问缓存、降权排序、当轮注入(`apply_inject`)及从`abshared`下沉的`sha12`/`purge_injected_turns` |
| `memory_extract.py` | 九分类抽取与提示词(`KNOW_PROMPT`),写入统一走`memory_store.commit_facts` |
| `memory_pack.py` | MemoryPack provider:`register()`向`abshared`注册种子/近况/写入三键供pulse取用,`write()`统一走`commit_facts` |
| `abshared.py`/`pluginlog.py` | 四件共用件,四份逐字节相同,由`scripts/shared-sync.py`同步 |

## 判据

- 静态:`python3 -m compileall -q 运行插件/astr-memory`全过;`python3 运行插件/scripts/shared-sync.py --check`输出`SHARED_SYNC: 2/2 同源`
- 仓级CI:仓库根目录`.github/workflows/checks.yml`(手动触发,跑全仓`compileall`+`shared-sync --check`+`prune-logs --selftest`);原仓内`_gates/`、`scripts/check-*.py`与`spec/`已于2026-12-09退役

## 踩过

- 注入落点只说一处:记忆块只挂当轮消息末尾(`memory_select.apply_inject`→`abshared.push_turn`),不进`system_prompt`、不进`req.contexts`、不落历史
- 群聊默认不注入记忆(除`[[公]]`),避免串台
- 降权口径:条目永不因时间被删。超`STALE_DAYS`(30)天未提及或近况超`JINKUANG_TTL`(45)天,权重乘`STALE_WEIGHT`(0.3),只压排序不剔候选;恢复提及即刷新`stale.json`。只有`/mem del`显式删除才真删
- 近况条目写入统一走`_stamp_body`补`[MM-DD]`戳;注入排序频次键与计数表写键同源(`memory_const.count_key`);复活仅写`assertions.jsonl`不改`memory.md`,`file_stamp`返回双戳

## 依赖

- 四件共用`abshared.py`/`pluginlog.py`:真源`astr-core`,改完跑`python3 运行插件/scripts/shared-sync.py --write`,禁手拷
- 数据在`plugins/astr-memory/data/memory.md`,不在`data_v4.db`;其余只用标准库与`astrbot.api`
