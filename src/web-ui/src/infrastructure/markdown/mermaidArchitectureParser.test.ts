import { describe, expect, it } from 'vitest';
import { parseArchSpec, parseMermaidAsBento } from './mermaidArchitectureParser';

describe('parseMermaidAsBento', () => {
  it('parses a wide 1 -> 5 -> 24 settings architecture tree into Bento groups', () => {
    const code = `
flowchart LR
  Root["设置中心<br/>5大类 · 24项"]
  Root --> G1["常规与外观"]
  Root --> G2["模型与推理"]
  Root --> G3["技能与工具"]
  Root --> G4["权限与安全"]
  Root --> G5["数据与诊断"]

  G1 --> A1["主题外观"]
  G1 --> A2["语言与地区"]
  G1 --> A3["字体与密度"]
  G1 --> A4["快捷键"]
  G1 --> A5["通知提醒"]

  G2 --> B1["默认模型"]
  G2 --> B2["推理强度"]
  G2 --> B3["上下文管理"]
  G2 --> B4["API 供应商"]
  G2 --> B5["本地引擎"]

  G3 --> C1["MCP 服务"]
  G3 --> C2["内置技能"]
  G3 --> C3["自动化任务"]
  G3 --> C4["设备控制"]
  G3 --> C5["外部代理"]

  G4 --> D1["执行审批"]
  G4 --> D2["路径白名单"]
  G4 --> D3["网络访问"]
  G4 --> D4["敏感操作保护"]

  G5 --> E1["会话记忆"]
  G5 --> E2["存储空间"]
  G5 --> E3["日志导出"]
  G5 --> E4["版本更新"]
  G5 --> E5["性能诊断"]
`;

    const model = parseMermaidAsBento(code);
    expect(model).not.toBeNull();
    expect(model?.kind).toBe('tree');
    expect(model?.title).toBe('设置中心');
    expect(model?.subtitle).toBe('5大类 · 24项');
    expect(model?.totalGroups).toBe(5);
    expect(model?.totalItems).toBe(24);
    expect(model?.groups[0].title).toBe('常规与外观');
    expect(model?.groups[0].items.map(i => i.label)).toEqual([
      '主题外观',
      '语言与地区',
      '字体与密度',
      '快捷键',
      '通知提醒',
    ]);
  });

  it('parses multi-subgraph architectural overviews without cross-group dataflow edges', () => {
    const code = `
flowchart TD
  Root[Flint 桌面端]
  subgraph UI[前端层]
    U1[Markdown 渲染]
    U2[场景导航]
    U3[外观引擎]
  end
  subgraph Core[核心层]
    C1[会话编排]
    C2[记忆系统]
    C3[工作区同步]
  end
  Root --> UI
  Root --> Core
`;

    const model = parseMermaidAsBento(code);
    expect(model).not.toBeNull();
    expect(model?.kind).toBe('subgraph');
    expect(model?.title).toBe('Flint 桌面端');
    expect(model?.totalGroups).toBe(2);
    expect(model?.totalItems).toBe(6);
    expect(model?.groups.map(g => g.title)).toEqual(['前端层', '核心层']);
  });

  it('parses Mermaid mindmap syntax into Bento cards', () => {
    const code = `
mindmap
  root((产品架构))
    接入层
      桌面客户端
      命令行 CLI
    能力层
      对话引擎
      工具生态
      持久记忆
`;

    const model = parseMermaidAsBento(code);
    expect(model).not.toBeNull();
    expect(model?.kind).toBe('mindmap');
    expect(model?.title).toBe('产品架构');
    expect(model?.totalGroups).toBe(2);
    expect(model?.totalItems).toBe(5);
  });

  it('returns null for tiny diagrams, decision workflows, cyclic graphs, cross-subgraph pipelines, and non-tree diagram types', () => {
    // Tiny diagram
    expect(parseMermaidAsBento('flowchart LR\nA-->B')).toBeNull();

    // Cyclic workflow
    expect(
      parseMermaidAsBento(`
flowchart TD
  A[开始] --> B[步骤1]
  B --> C[步骤2]
  B --> D[步骤3]
  C --> E[检查]
  D --> F[日志]
  E --> B
`),
    ).toBeNull();

    // Decision diamond + merge workflow (multi in-degree)
    expect(
      parseMermaidAsBento(`
flowchart TD
  A[提交请求] --> B{鉴权通过?}
  B -->|是| C[执行任务]
  B -->|否| D[返回401]
  C --> E{结果有效?}
  E -->|是| F[写入缓存]
  E -->|否| G[记录错误]
  F --> H[结束]
  G --> H
  D --> H
`),
    ).toBeNull();

    // Cross-subgraph dataflow
    expect(
      parseMermaidAsBento(`
flowchart LR
  subgraph Client[客户端]
    A1[页面]
    A2[状态库]
    A3[请求层]
  end
  subgraph Server[服务端]
    B1[网关]
    B2[业务服务]
    B3[数据库]
  end
  A3 --> B1
`),
    ).toBeNull();

    // Sequence / block / state diagrams
    expect(parseMermaidAsBento('sequenceDiagram\nA->>B: hello')).toBeNull();
    expect(parseMermaidAsBento('block-beta\ncolumns 2\na b')).toBeNull();
  });
});

describe('parseArchSpec', () => {
  it('parses indented arch syntax with subtitles and nested subitems, including partial streaming chunks', () => {
    const spec = `
设置中心 | 3 大类
  外观与主题
    棱镜光学 | Obsidian / Pearl / Dawn / Dusk
    字号密度
  模型配置
    主力模型
      Claude
      Gemini
    上下文压缩
`;
    const model = parseArchSpec(spec);
    expect(model).not.toBeNull();
    expect(model?.kind).toBe('arch');
    expect(model?.title).toBe('设置中心');
    expect(model?.subtitle).toBe('3 大类');
    expect(model?.totalGroups).toBe(2);
    expect(model?.groups[0].items[0]).toMatchObject({
      label: '棱镜光学',
      subtitle: 'Obsidian / Pearl / Dawn / Dusk',
    });
    expect(model?.groups[1].items[0].children?.map(c => c.label)).toEqual(['Claude', 'Gemini']);
  });
});
