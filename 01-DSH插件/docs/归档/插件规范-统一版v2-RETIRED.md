# 插件规范(统一版 v2 · 2026-11-22)

> 适用:DSH侧(`E:\Dev\DSH-Plugins` 及其副本)与AB侧(AstrBot四件及其副本)
> 本件由《DSH插件规范v1》与《AB插件规范v1》合并优化而成,取代二者;两侧差异只留语言与装载面两处
> 一条规则配一条能跑的判据;判据跑不了的写明人工核

## 一、总则

1. **判据优先**:没有判据不算开工;判据必须能红,附不出变异样本的判据不许进仓
2. **不许为过判据改运行时行为或标识**(entry id、包名、导出名、shebang、加载顺序);判据逼出无收益改动时先改规则

## 二、结构

3. **目录与命名一一对应**:DSH目录名=包名(去scope,kebab,仅`dsh-<x>`与`<x>-dsh`两形态);AB目录名=`astr-<域>`,模块小写蛇形,插件类驼峰,三者同源
4. **必备清单**:DSH要package.json九必填(name/version/description/type/license/files/exports/peerDependencies)+dsh.bundle.patch;AB要main.py+metadata.yaml,有配置面再加_conf_schema.json
5. **入口单一**:DSH入口`lib/index.js`;AB的`main.py`只做薄壳,方法体下沉到`<域>_*.py`
6. **共享件单一真源**:DSH的`_shared`脚本层与AB的`abshared.py`／`pluginlog.py`都只有一个写入口,只许走脚本同步,禁手拷

## 三、文档

7. **README五节**:一句话(做什么)／装法／开关／判据／踩过;缺节即违规
8. **文档不写死数字**:"N件/N个/N条"这类总数一律写"以判据输出为准";历史数字带"当时/原来"标记
9. **退役要标**:退役件首行标RETIRED(或放RETIRED.md),目录不删;死代码不做美容

## 四、代码与注释

10. **头注释五段**:每个代码文件首块齐"做什么／入口／判据／变更／踩过",一key一行;DSH行首`*`,AB行首`#`;可执行脚本允许shebang在前
11. **异常**:禁裸`except:`/`catch{}`;可吞异常要么记数要么留一行why注释
12. **常量单一真源**:计数类数字只留一处;值同语义不同的一律缓办,不许为凑数合并
13. **文本口径**:中文旁不留空格,全角括号与斜杠改半角,连续空格压一格,单行注释句末不加句号,单句不超过九十六字;归档段原样保留

## 五、测试与判据

14. **测试类归属**:正本(活源)载全部测试类内容,副本不放;判据件留在原处,需要时借用
15. **新增闸入总闸**:新判据必须登记进总闸清单(DSH`plugin-lint`的码表／AB的`run-all-gates.py`的CHECK_NAMES),带`--selftest`能红,不许改阈值凑绿

## 六、提交与回退

16. **提交形态**:`<type>(<scope>): <摘要>`,正文必须有"判据:"行;分支开发,不直接提交main
17. **回退只走git**:不留`.bak`／`.old`／`.orig`／副本;删除走回收站;大件不入历史

## 七、豁免

18. **上游派生件豁免**:native包、npm派生件、fork来的上游仓不套本机头注释与manifest口径;豁免须在副本索引里登记包名与理由,判据读数保留红项

## 八、判据一览

| 面 | DSH | AB |
| --- | --- | --- |
| 结构体检 | `node _shared/tools/plugin-lint.mjs <根>` | `python -X utf8 scripts/run-all-gates.py` |
| 文本体检 | 同上(S11)或`textlint.mjs --json <根>` | 同上(check-text-pools等) |
| 静态 | `node --check <js>` | `python -m compileall`、`flake8 --select=F401,F811,F841` |
| 载入 | profile的bundles列表核对 | AB日志载入行+0 ERROR |

## 九、两侧差异

| 面 | DSH侧 | AB侧 |
| --- | --- | --- |
| 语言 | JavaScript(ESM) | Python 3 |
| 装载 | profile的package.json+bundles | `<USERPROFILE>\.astrbot\data\plugins` |
| 清单 | package.json+`cordis.patch.yml` | metadata.yaml+`_conf_schema.json` |
| 判据闸 | `plugin-lint`(S码) | `run-all-gates.py`(CHECK_NAMES) |
| 副本三件 | 00-索引／结构说明／内容梳理 | 同左 |
