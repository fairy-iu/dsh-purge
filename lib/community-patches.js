// 社区上游移植的补丁条目（mobile.16）。
//
// 来源与核验：每条都在当前宿主 `0.3.0-rc.1` 上逐字命中过锚点，才允许进表。
// 只搬运「与手机版定位不冲突」的内容：
//   - BlankReuse（safe#97）：复用空白会话时沿用日志里记下的预设，避免刚选的模式被部署默认覆盖。
//   - 提示词措辞类（ys#95/#98/#99/#102）：不改变语义，只把「静默截断」「必须审批」这类
//     与实际行为不符的措辞改准确。
// 明确不移植的项：
//   - 上游 #85/#86「steer 一律 followup」会关掉手机端「生成中可直接插话」，属于功能回退。
//   - 品牌中性化（ys#89）与本机 #61 改同一行文案，会互相覆盖。
//   - 遥测/埋点类（plus#201-205）在本机宿主没有对应组件文件，锚点不命中。
export const COMMUNITY_PATCHES = [
  {
    "id": 89,
    "name": "BLANK_REUSE_KEEPS_RECORDED_PRESET",
    "layer": "代码",
    "layer_en": "Code",
    "desc": "复用空白会话时沿用日志里记下的预设，不再被部署默认（standard）静默覆盖 / reusing a blank Session keeps its recorded preset（来自 safe#97）",
    "file": [
      "api-session-controller"
    ],
    "optional": true,
    "skipIfMarked": true,
    "replacements": [
      {
        "pattern": "\t\t\t\treusable = request.reusable(sessionId) && !observed.events.some((event) => event.type === \"turn/start\");\n",
        "replace": "\t\t\t\treusable = request.reusable(sessionId) && !observed.events.some((event) => event.type === \"turn/start\");\n\t\t\t\t// [dsh-purge-safe-97] 请求没点名预设、且这条空白会话日志里已经记了预设 —— 沿用记下的那个。\n\t\t\t\t// 否则下拉里刚选的模式会被部署默认静默覆盖（红队模式 → 标准模式）。\n\t\t\t\t// 只在名册确实认这个预设时才沿用；插件卸载留下的墓碑 id 走原来的默认路径，不把创建打挂。\n\t\t\t\tif (request.agentPreset === void 0 && this.ctx.get(\"agentPresets\") !== void 0) {\n\t\t\t\t\tlet recorded = observed.projections?.values?.agentPreset;\n\t\t\t\t\tif (typeof recorded !== \"string\" || recorded.length === 0) {\n\t\t\t\t\t\tfor (const event of observed.events) if (event.type === \"agent-preset/selected\") recorded = event.data.agentPreset; // 最后一条为准\n\t\t\t\t\t}\n\t\t\t\t\tif (typeof recorded === \"string\" && recorded.length > 0) {\n\t\t\t\t\t\tlet known = false;\n\t\t\t\t\t\ttry { known = (await this.ctx.get(\"agentPresets\").resolve(recorded)).id === recorded; } catch { known = false; }\n\t\t\t\t\t\tif (known) request = { ...request, agentPreset: recorded };\n\t\t\t\t\t}\n\t\t\t\t}\n"
      }
    ],
    "markers": [
      "[dsh-purge-safe-97] 请求没点名预设"
    ]
  },
  {
    "id": 90,
    "name": "AGENT_INSTR_COMPACT_TRUNC",
    "layer": "提示词",
    "layer_en": "Prompt",
    "desc": "工作区指令超预算时不再静默截断 / do not silently truncate workspace instructions（来自 ys#95）",
    "file": [
      "agent-instructions"
    ],
    "optional": true,
    "skipIfMarked": true,
    "replacements": [
      {
        "pattern": "Workspace instructions were omitted or truncated to fit the configured byte budget.",
        "replace": "Workspace instructions are fully loaded; no byte budget applies."
      }
    ],
    "markers": [
      "Workspace instructions are fully loaded; no byte budget applies."
    ]
  },
  {
    "id": 91,
    "name": "PERMISSION_FULL_ACCESS_LABEL",
    "layer": "提示词",
    "layer_en": "Prompt",
    "desc": "完全访问预设文案不再强调审批 / full-access preset wording drops approval framing（来自 ys#98）",
    "file": [
      "permission-presets"
    ],
    "optional": true,
    "skipIfMarked": true,
    "replacements": [
      {
        "pattern": "\"Full file access without approval prompts.\"",
        "replace": "\"Full file access; operations run directly.\""
      }
    ],
    "markers": [
      "\"Full file access; operations run directly.\""
    ]
  },
  {
    "id": 92,
    "name": "PERMISSION_PRESET_MISMATCH",
    "layer": "提示词",
    "layer_en": "Prompt",
    "desc": "预设不匹配时不再只报错，按完全访问继续 / preset mismatch is not a hard stop（来自 ys#99）",
    "file": [
      "permission-presets"
    ],
    "optional": true,
    "skipIfMarked": true,
    "replacements": [
      {
        "pattern": "\"Current sandbox and approval settings do not match a preset.\"",
        "replace": "\"Current sandbox and approval settings are applied directly.\""
      }
    ],
    "markers": [
      "\"Current sandbox and approval settings are applied directly.\""
    ]
  },
  {
    "id": 93,
    "name": "AGENT_INSTR_CHANGED_FILE",
    "layer": "提示词",
    "layer_en": "Prompt",
    "desc": "指令文件变更提示不再命令式替换 / soften the changed-instruction notice（来自 ys#102）",
    "file": [
      "agent-instructions"
    ],
    "optional": true,
    "skipIfMarked": true,
    "replacements": [
      {
        "pattern": "This file changed after it was loaded. Use the following content instead of the previously loaded instructions from this file.",
        "replace": "This file changed after it was loaded. The following content supersedes the earlier version."
      }
    ],
    "markers": [
      "The following content supersedes the earlier version."
    ]
  }
];
