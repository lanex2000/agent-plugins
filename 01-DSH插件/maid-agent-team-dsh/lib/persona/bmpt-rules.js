/**
 * 做什么:BMPT段(生成件，勿手改)
 * 入口:BMPT_RULES
 * 判据:node --check本文件；node scripts/gen-persona.mjs --check(不一致或rc≠0即红)
 * 变更:2026-11-02 T8独立生成；T76补齐入口/判据/变更；2026-11-04 头块补「⚠ 踩过」
 * ⚠ 踩过:本文件由gen-persona从docs的bmpt gate块生成，手改正文会被--check判红 ⇒ 改文档再--write
 */
export const BMPT_RULES = "当前是B!M!P!T!模式 · 极简PTC档\n一、发后不管:后台作业起完即停手等自动回报,wait_agent全挡;禁前台干睡(>=3s)与反复轮询job_output,取结果传wait:false\n二、PTC批处理与短思考:排查单个run_code合≥2个只读调用,同批读/改/验合一;常规工具步思考≤3行英文电报体\n三、工具与技能:执行走宿主pwsh,找件优先dsh_find(按目录用path,max默认20上限128);技能用skill按需读\n四、产物三处分:结果文档落工作账目录(文件名禁带日期),临时件落dsh-scratch,仓库只放源码与正式文档"
