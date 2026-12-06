# astr-migrate

## 做什么
旧记忆件`astr-memory`到新基座`memory_companion`的迁移件。读旧`memory.md`、`assertions.jsonl`与人物卡，自动过滤已作废旧条，只搬人物卡、关系基线`stage`、近期要点；情绪数值一律不迁。

## 装法
不当插件装，不放进`plugins`目录。在副本里直接跑：
- 预演：`python -X utf8 migrate.py --data <旧件data目录>`
- 落库：`python -X utf8 migrate.py --data <旧件data目录> --target <新库.db> [--pulse <pulse.db>] [--out <输出目录>] --apply`
本目录不部署到正本(一次性工具，正本只需插件)。

## 开关
- `--data <目录>`：必填，旧`astr-memory`的`data`目录
- `--target <新库.db>`：`--apply`时必填，上游新库SQLite路径；落库前若目标库已存在，自动备份为`.bak`
- `--apply`：真落盘，写`migration-plan.json`并按内容确定性去重幂等写入目标库；不带就是`dry-run`，一个字不写
- `--pulse <pulse.db>`：给了才取关系阶段`stage`并写入目标库；`drives`恒不读
- `--out <目录>`：计划文件落盘位置，默认与`--data`同目录，不存在时自动创建
- 旧件`data`或`--out`下存在`ab_clear_tombstone.json`即拒绝运行

## 判据
`python -X utf8 migrate.py --data <dir>`打印两行：`COUNTS`(三源条数与已作废过滤数)与`PLAN`(搬几件、跳过几组)。`plan_total`与独立统计的`kept_rows`不等即`STOP`返回1且不写盘；`--apply`按增量对账校验`after == before + written`，重复执行严格幂等。

## 踩过
- 源文件不在时不能当「0条对账平」放过，必须`STOP`返回2
- 清空墓碑要同时查旧件`data`与`--out`两处，只查一处会漏
- 迁移必须先按`assertions.jsonl`重放过滤已作废旧条，否则旧事实会在新库复活
