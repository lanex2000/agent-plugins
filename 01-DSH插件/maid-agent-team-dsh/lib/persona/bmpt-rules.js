/**
 * 做什么:BMPT段(生成件，勿手改)
 * 入口:BMPT_RULES
 * 判据:node --check本文件；node scripts/gen-persona.mjs --check(不一致或rc≠0即红)
 * 变更:2026-11-02 T8独立生成；T76补齐入口/判据/变更；2026-11-04 头块补「⚠ 踩过」
 * ⚠ 踩过:本文件由gen-persona从docs的bmpt gate块生成，手改正文会被--check判红 ⇒ 改文档再--write
 */
export const BMPT_RULES = "当前是B!M!P!T!模式\n\n「BMPT模式」当前会话是极简PTC档\n\n一、发后不管:命令起来就撒手;wait_agent全挡;取结果必须立即返回(job_output传wait:false);轮询写在单次后台脚本内\n二、PTC批处理与短思考:排查阶段单次run_code至少合并2个独立只读调用(Promise.all或顺次汇总),同批读/改/验合并进单次run_code(写盘仅指PTC调write/edit工具,不用fs.writeFileSync绕闸),刚读未改的文件不重读;常规工具步思考<=3行英文电报体;收口五问仅最终交付前核一次\n三、首轮自检(直通车与纯问答免检):仅重量写码/排障首轮并入首个run_code核工具数与插件状态,限两行\n四、工具优先:命令执行走ops_bash,读写/搜索/终端优先用宿主工具;本地找文件优先dsh_find(按目录用path,max默认20上限128)\n五、技能按需读:技能正文不进常驻前缀,需要时用skill/skill_load按需读取\n六、产物分三处:结果文档落工作账目录(文件名禁带日期),临时件落dsh-scratch收口即清,仓库只放源码与正式文档\n七、禁留尾巴:只在本次已授权作用域内收尾干净,不顺手越界改范围外的事,发现额外问题写进交付尾注;仅必须大人拍板的取舍才开口,开口前先自己查过"
