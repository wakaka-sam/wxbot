// Shared, public command vocabulary. Contains no account/runtime configuration.
// Commands with `hidden: true` remain callable for backward compatibility / power-user links,
// but are omitted from the `/` autocomplete menu and `/help` overview to keep the menu clean.
export const COMMANDS=[
 {name:'new',summary:'开启新对话（清空上下文）',usage:'/new',example:'/new'},
 {name:'stop',summary:'停止当前回复并取消排队消息',usage:'/stop',example:'/stop'},
 {name:'usage',displayName:'quota',summary:'查看美元额度、加油包余额与用量',usage:'/quota 或 /usage',example:'/quota'},
 {name:'model',summary:'查看或切换当前对话模型',usage:'/model；/model <模型ID或编号>；/model default',example:'/model default',restricted:'model-switch'},
 {name:'modellist',summary:'查看可选模型、单价与解锁档位',usage:'/modellist [refresh]',example:'/modellist'},
 {name:'effort',summary:'切换思考强度（低/中/高/极高）',usage:'/effort；/effort <low|medium|high|xhigh|default>',example:'/effort low',restricted:'model-switch'},
 {name:'pay',summary:'查看月卡套餐、永久加油包与闲鱼购码',usage:'/pay',example:'/pay'},
 {name:'apikey',summary:'获取第三方工具直连 API Key 与接口地址',usage:'/apikey；/apikey rotate [sub|balance]',example:'/apikey'},
 {name:'redeem',summary:'输入月卡或加油包兑换码秒到账',usage:'/redeem <兑换码>',example:'/redeem WX-A3K9-M7Q2-8N4P'},
 {name:'invite',summary:'获取专属邀请海报、链接与两阶段奖励进度',usage:'/invite [poster|text]',example:'/invite'},
 {name:'remind',summary:'创建定时提醒',usage:'/remind <30m|2h|1d> <内容>；或 /remind daily <HH:mm> <内容>',example:'/remind 30m 该喝水了'},
 {name:'tasks',summary:'查看我的定时任务',usage:'/tasks [页码]',example:'/tasks'},
 {name:'status',summary:'查看连接、运行与额度状态',usage:'/status',example:'/status'},
 {name:'account',summary:'查看账号与邮箱绑定状态',usage:'/account',example:'/account'},
 {name:'feedback',summary:'向管理员提交建议或问题反馈',usage:'/feedback <反馈内容>',example:'/feedback 希望支持导出聊天记录'},
 {name:'help',summary:'查看常用命令和用法',usage:'/help [命令名]',example:'/help remind'},
 // Hidden low-frequency / power-user / legacy commands (still callable directly)
 {name:'guide',summary:'分步创建待办、提醒、收藏和设置',usage:'/guide；/guide 选项或内容；/guide back|cancel',example:'/guide',hidden:true},
 {name:'todo',summary:'管理待办、截止时间和优先级',usage:'/todo [today|all|done-list]；/todo add 时间|none high|normal|low 标题；/todo done ID；/todo edit ID title|due|priority 值；/todo delete ID',example:'/todo add 30m high 提交方案',hidden:true},
 {name:'save',summary:'收藏链接、消息或文件',usage:'/save link URL [标题]；/save message 消息编号 [标题]；/save file 附件ID [标题]',example:'/save link https://example.com 参考资料',hidden:true},
 {name:'collection',summary:'查询收藏、标签和稍后读',usage:'/collection [list|unread]；/collection show|read|unread|delete ID；/collection tags ID 标签1,标签2；/collection search 关键词；/collection tag 标签；/collection export',example:'/collection unread',hidden:true},
 {name:'settings',summary:'查看模型、时区和功能限制',usage:'/settings',example:'/settings',hidden:true},
 {name:'whoami',summary:'查看自己的账号与助手',usage:'/whoami',example:'/whoami',hidden:true},
 {name:'task',summary:'查看或管理一个任务',usage:'/task <ID> [show|history|pause|resume|cancel|run] [历史游标]',example:'/task 任务ID history',hidden:true},
 {name:'search',summary:'搜索自己的历史对话和任务结果',usage:'/search [before:游标] 关键词',example:'/search 项目计划',hidden:true},
 {name:'message',summary:'查看搜索结果的原始消息',usage:'/message 消息编号',example:'/message 123',hidden:true},
 {name:'notify',summary:'设置免打扰、最终回复、任务摘要和 24 小时提醒',usage:'/notify；/notify quiet 23:00 08:00|off；/notify final on|off；/notify digest 30|off；/notify window on|off',example:'/notify quiet 23:00 08:00',hidden:true},
 {name:'webhook',summary:'管理第三方图文推送 Webhook 链接',usage:'/webhook [list]；/webhook create 名称；/webhook pause|resume|rotate|delete ID前缀',example:'/webhook create 监控告警',hidden:true},
 {name:'memory',summary:'查看、添加和删除快捷记忆',usage:'/memory [list 页码|show 文件路径|add 内容|delete 记忆ID]',example:'/memory add 回复简短',hidden:true},
 {name:'templates',summary:'查看可用任务模板',usage:'/templates',example:'/templates',hidden:true},
 {name:'template',summary:'预览或创建模板任务',usage:'/template 模板ID preview|create HH:mm 主题',example:'/template morning preview 09:00 科技动态',hidden:true},
];
export const COMMAND_ALIASES={config:'settings',schedule:'tasks',models:'modellist',think:'effort',reasoning:'effort',fb:'feedback',webhooks:'webhook',credits:'usage',quota:'usage',recharge:'pay',billing:'pay',topup:'pay',key:'apikey',api:'apikey',apikeys:'apikey',code:'redeem',cdk:'redeem',duihuan:'redeem',ref:'invite',referral:'invite',yaoqing:'invite','?':'help'};
export function parseCommand(text){
 if(typeof text!=='string')return null;
 const match=text.trim().match(/^\/([a-z][a-z0-9_-]*|\?)(?:\s+([\s\S]*))?$/i);
 if(!match)return null;
 const name=match[1].toLowerCase();return {name:COMMAND_ALIASES[name]||name,args:(match[2]||'').trim(),original:name};
}
export function visibleCommands({canSwitchModel=false,includeHidden=false}={}){
 return COMMANDS.filter(c=>(includeHidden||!c.hidden)&&(!c.restricted||(c.restricted==='model-switch'&&Boolean(canSwitchModel))));
}
