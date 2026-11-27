import { describe, expect, it } from 'vitest';

import { buildToolCall } from '../../src/tools/build.js';
import {
  createToolMaps,
  detectToolNames,
  filterUnknownToolCalls,
  normalizeToolArguments,
  normalizeToolName,
  resolveToolName,
} from '../../src/tools/names.js';
import type { ToolCallPayload, ToolDefinition } from '../../src/types/message.js';

/** CodeBuddy 风格的工具定义：filePath 是驼峰。 */
const CODEBUDDY_TOOLS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'write_to_file',
      description: 'Write a file',
      parameters: {
        type: 'object',
        properties: { filePath: { type: 'string' }, content: { type: 'string' } },
        required: ['filePath', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'replace_in_file',
      description: 'Edit a file',
      parameters: {
        type: 'object',
        properties: {
          filePath: { type: 'string' },
          old_str: { type: 'string' },
          new_str: { type: 'string' },
        },
        required: ['filePath', 'old_str', 'new_str'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      parameters: { type: 'object', properties: { filePath: { type: 'string' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_dir',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
    },
  },
];

/** Trae 风格：标准名 + 下划线参数。 */
const TRAE_TOOLS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'Write',
      parameters: {
        type: 'object',
        properties: { file_path: { type: 'string' }, content: { type: 'string' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'SearchReplace',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string' },
          old_str: { type: 'string' },
          new_str: { type: 'string' },
        },
      },
    },
  },
];

describe('detectToolNames', () => {
  it('按参数特征识别 CodeBuddy 的写/改/读工具（filePath 驼峰也算 file_path）', () => {
    expect(detectToolNames(CODEBUDDY_TOOLS)).toEqual({
      write: 'write_to_file',
      edit: 'replace_in_file',
      read: 'read_file',
    });
  });

  it('识别 Trae 的标准名工具', () => {
    expect(detectToolNames(TRAE_TOOLS)).toEqual({ write: 'Write', edit: 'SearchReplace' });
  });

  it('只有 path 的工具不当作读取工具（path 可能是目录）', () => {
    const tools: ToolDefinition[] = [
      {
        type: 'function',
        function: { name: 'list_dir', parameters: { properties: { path: {} } } },
      },
    ];
    expect(detectToolNames(tools)).toEqual({});
  });

  it('带 content 的不当作读取工具', () => {
    const tools: ToolDefinition[] = [
      {
        type: 'function',
        function: {
          name: 'create_file',
          parameters: { properties: { file_path: {}, content: {} } },
        },
      },
    ];
    expect(detectToolNames(tools)).toEqual({ write: 'create_file' });
  });
});

describe('normalizeToolName / normalizeParamKey', () => {
  it('去掉非字母数字并小写', () => {
    expect(normalizeToolName('write_to_file')).toBe('writetofile');
    expect(normalizeToolName('SearchReplace')).toBe('searchreplace');
    expect(normalizeToolName('replace-in-file')).toBe('replaceinfile');
    expect(normalizeToolName(null)).toBe('');
  });
});

describe('createToolMaps', () => {
  it('建立 归一化参数名 → 客户端原始参数名 的映射', () => {
    const maps = createToolMaps(CODEBUDDY_TOOLS);
    expect(maps.name).toEqual({
      write: 'write_to_file',
      edit: 'replace_in_file',
      read: 'read_file',
    });
    // 归一化键只保留小写字母
    expect(maps.param['write_to_file']).toEqual({ filepath: 'filePath', content: 'content' });
  });

  it('没有工具时返回空映射', () => {
    expect(createToolMaps([])).toEqual({ name: {}, param: {}, props: {} });
  });
});

describe('resolveToolName', () => {
  const allowed = ['write_to_file', 'replace_in_file', 'read_file', 'list_dir'];
  const maps = createToolMaps(CODEBUDDY_TOOLS);

  it('完全相同直接返回', () => {
    expect(resolveToolName('write_to_file', allowed, maps)).toBe('write_to_file');
  });

  it('归一化相同也能匹配', () => {
    expect(resolveToolName('WriteToFile', allowed, maps)).toBe('write_to_file');
    expect(resolveToolName('write-to-file', allowed, maps)).toBe('write_to_file');
  });

  it('⚠️ 近似名必须映射到客户端真实工具名，不能丢弃', () => {
    // 实测 AI 输出 write_file，客户端只有 write_to_file
    expect(resolveToolName('write_file', allowed, maps)).toBe('write_to_file');
    expect(resolveToolName('Write', allowed, maps)).toBe('write_to_file');
    expect(resolveToolName('create_file', allowed, maps)).toBe('write_to_file');
    expect(resolveToolName('edit', allowed, maps)).toBe('replace_in_file');
    expect(resolveToolName('SearchReplace', allowed, maps)).toBe('replace_in_file');
    expect(resolveToolName('str_replace', allowed, maps)).toBe('replace_in_file');
    expect(resolveToolName('Read', allowed, maps)).toBe('read_file');
  });

  it('没有 maps 时的兜底：用整组语义词匹配客户端工具名', () => {
    expect(resolveToolName('read', ['read_file'])).toBe('read_file');

    // `replace_in_file` 不含 "edit"，但含 edit 组的另一个词 "replace" → 能命中。
    // （旧实现只拿 kind 字面量去比，这里曾经匹配不上。）
    expect(resolveToolName('edit', ['replace_in_file'])).toBe('replace_in_file');
    expect(resolveToolName('edit', ['replace_in_file'], maps)).toBe('replace_in_file');
  });

  it('⭐ create_file(path, content) 也能被 write 组兜底命中', () => {
    const createTools: ToolDefinition[] = [
      {
        type: 'function',
        function: {
          name: 'create_file',
          description: '创建文件',
          parameters: {
            type: 'object',
            properties: { path: { type: 'string' }, content: { type: 'string' } },
            required: ['path', 'content'],
          },
        },
      },
    ];
    const createMaps = createToolMaps(createTools);

    expect(resolveToolName('write_file', ['create_file'], createMaps)).toBe('create_file');
    // 名字里带 create 但 schema 不是文件（如 create_goal）→ 拒绝
    expect(
      resolveToolName(
        'write_file',
        ['create_goal'],
        createToolMaps([
          {
            type: 'function',
            function: {
              name: 'create_goal',
              parameters: { type: 'object', properties: { goal: { type: 'string' } } },
            },
          },
        ]),
      ),
    ).toBe('');
  });

  it('无法解析时返回空字符串', () => {
    expect(resolveToolName('totally_unknown_tool', allowed, maps)).toBe('');
    expect(resolveToolName('', allowed, maps)).toBe('');
    expect(resolveToolName('write', [], maps)).toBe('');
  });

  /**
   * ⭐ 2026-11-21 用户截图事故：
   *
   * ```text
   * memory_write 收到未知参数 "file_path"。可用参数: "content","scope","target","source"
   * ```
   *
   * 根因：客户端只有「记忆工具」`memory_write`（参数 content/scope/target/source）
   * 和 `read_file`，没有真正的写文件工具。模型输出 `write_file(file_path, content)`
   * 后，别名兜底只做「归一化名包含 write」→ 命中 `memory_write`，
   * 参数原样保留 `file_path` → 客户端拒收。
   *
   * 修法：兜底匹配**同时校验 schema**（名字像 + 参数面也像）。
   */
  it('⚠️ 名字含 write 但 schema 不是写文件 → 不能当成 write 工具', () => {
    const memoryTools: ToolDefinition[] = [
      {
        type: 'function',
        function: {
          name: 'memory_write',
          description: '写记忆',
          parameters: {
            type: 'object',
            properties: {
              content: { type: 'string' },
              scope: { type: 'string' },
              target: { type: 'string' },
              source: { type: 'string' },
            },
            required: ['content'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'read_file',
          description: '读文件',
          parameters: {
            type: 'object',
            properties: { file_path: { type: 'string' } },
            required: ['file_path'],
          },
        },
      },
    ];
    const memMaps = createToolMaps(memoryTools);
    const memAllowed = memoryTools.map((t) => t.function!.name!);

    // 修复前：这三个都会被解析成 memory_write
    expect(resolveToolName('write_file', memAllowed, memMaps)).toBe('');
    expect(resolveToolName('Write', memAllowed, memMaps)).toBe('');
    expect(resolveToolName('create_file', memAllowed, memMaps)).toBe('');

    // 真正的读工具仍然能命中
    expect(resolveToolName('Read', memAllowed, memMaps)).toBe('read_file');
  });

  it('名字像 + schema 也像 → 仍然允许兜底（不误伤正常映射）', () => {
    const fileTools: ToolDefinition[] = [
      {
        type: 'function',
        function: {
          name: 'my_write_helper',
          description: '写文件',
          parameters: {
            type: 'object',
            properties: { path: { type: 'string' }, content: { type: 'string' } },
            required: ['path', 'content'],
          },
        },
      },
    ];
    const fileMaps = createToolMaps(fileTools);
    const fileAllowed = ['my_write_helper'];

    expect(resolveToolName('write_file', fileAllowed, fileMaps)).toBe('my_write_helper');
  });
});

describe('filterUnknownToolCalls', () => {
  const maps = createToolMaps(CODEBUDDY_TOOLS);

  const call = (name: string, args = '{}'): ToolCallPayload => ({
    id: 'call_x',
    type: 'function',
    function: { name, arguments: args },
  });

  it('已知工具名直接保留', () => {
    const { valid, dropped } = filterUnknownToolCalls([call('list_dir')], CODEBUDDY_TOOLS, maps);
    expect(valid).toHaveLength(1);
    expect(dropped).toHaveLength(0);
  });

  it('⚠️ 近似名映射后保留（不能整条丢弃）', () => {
    const { valid, dropped } = filterUnknownToolCalls(
      [call('write_file'), call('SearchReplace')],
      CODEBUDDY_TOOLS,
      maps,
    );
    expect(valid.map((c) => c.function.name)).toEqual(['write_to_file', 'replace_in_file']);
    expect(dropped).toHaveLength(0);
  });

  it('真正未知的工具名被丢弃', () => {
    const { valid, dropped } = filterUnknownToolCalls(
      [call('totally_made_up'), call('list_dir')],
      CODEBUDDY_TOOLS,
      maps,
    );
    expect(valid.map((c) => c.function.name)).toEqual(['list_dir']);
    expect(dropped.map((c) => c.function.name)).toEqual(['totally_made_up']);
  });

  it('平台自带工具（search 等）会被丢弃', () => {
    const { valid, dropped } = filterUnknownToolCalls([call('search')], CODEBUDDY_TOOLS, maps);
    expect(valid).toHaveLength(0);
    expect(dropped.map((c) => c.function.name)).toEqual(['search']);
  });

  it('客户端未提供工具列表时全部放行', () => {
    const { valid, dropped } = filterUnknownToolCalls([call('anything')], [], maps);
    expect(valid).toHaveLength(1);
    expect(dropped).toHaveLength(0);
  });

  it('空输入返回空结果', () => {
    expect(filterUnknownToolCalls([], CODEBUDDY_TOOLS, maps)).toEqual({ valid: [], dropped: [] });
    expect(filterUnknownToolCalls(null, CODEBUDDY_TOOLS, maps)).toEqual({
      valid: [],
      dropped: [],
    });
  });

  /**
   * ⭐ 2026-11-21 用户复测仍报错，根因是**调用点没传 maps**：
   *
   * 修好 `resolveToolName` 的 schema 校验后，`routes/chat.ts` 仍用
   * `filterUnknownToolCalls(current, tools)`（两参）→ `props` 为空 →
   * 退化成「只看名字」→ `write_file` 又被映射成 `memory_write`。
   *
   * 这条用例把「必须传 maps」钉死：同一个调用，传与不传结果相反。
   */
  it('⭐ 必须传 maps：不传就会把 write_file 误映射成 memory_write', () => {
    const memoryTools: ToolDefinition[] = [
      {
        type: 'function',
        function: {
          name: 'memory_write',
          description: '写记忆',
          parameters: {
            type: 'object',
            properties: {
              content: { type: 'string' },
              scope: { type: 'string' },
              target: { type: 'string' },
              source: { type: 'string' },
            },
            required: ['content'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'read_file',
          description: '读文件',
          parameters: {
            type: 'object',
            properties: { file_path: { type: 'string' } },
            required: ['file_path'],
          },
        },
      },
    ];
    const memoryMaps = createToolMaps(memoryTools);
    const calls = [
      call('write_file', JSON.stringify({ file_path: '/tmp/a.md', content: 'hello' })),
    ];

    // 传 maps（路由层现在的写法）：schema 不匹配 → 丢弃 → 上层触发动作恢复轮
    const withMaps = filterUnknownToolCalls(calls, memoryTools, memoryMaps);
    expect(withMaps.valid).toHaveLength(0);
    expect(withMaps.dropped.map((c) => c.function.name)).toEqual(['write_file']);

    // ⚠️ 不传 maps（修复前的写法）：这是**错误行为**，留着是为了说明「为什么必须传」
    const withoutMaps = filterUnknownToolCalls(calls, memoryTools);
    expect(withoutMaps.valid.map((c) => c.function.name)).toEqual(['memory_write']);
  });

  it('⚠️ 客户端没有的标准名（Write/Read/...）不能「兼容保留」', () => {
    const onlyMemory: ToolDefinition[] = [
      {
        type: 'function',
        function: {
          name: 'memory_write',
          parameters: { type: 'object', properties: { content: { type: 'string' } } },
        },
      },
    ];

    // 保留只会让客户端报「未知工具 Write」；丢弃才能触发动作恢复轮。
    const { valid, dropped } = filterUnknownToolCalls(
      [call('Write', '{"file_path":"/a.md","content":"x"}'), call('Read', '{"file_path":"/a.md"}')],
      onlyMemory,
      createToolMaps(onlyMemory),
    );

    expect(valid).toHaveLength(0);
    expect(dropped.map((c) => c.function.name)).toEqual(['Write', 'Read']);
  });
});

describe('normalizeToolArguments', () => {
  it('把 SearchReplace 的各种别名归一到 old_str/new_str', () => {
    const out = normalizeToolArguments('SearchReplace', {
      path: '/a/b.txt',
      search: 'old',
      replace: 'new',
    });
    expect(out).toEqual({ file_path: '/a/b.txt', old_str: 'old', new_str: 'new' });
  });

  it('path → file_path 仅对需要 file_path 的工具生效', () => {
    expect(normalizeToolArguments('Read', { path: '/a.txt' })).toEqual({ file_path: '/a.txt' });
    // LS 用 path 表示目录，不能映射
    expect(normalizeToolArguments('LS', { path: '/a' })).toEqual({ path: '/a' });
  });

  it('标准参数名的值优先于别名（冲突时不覆盖）', () => {
    const out = normalizeToolArguments('SearchReplace', {
      old_str: 'standard',
      oldText: 'alias',
    });
    expect(out['old_str']).toBe('standard');
  });

  it('write_file 的内容别名归一到 content', () => {
    expect(normalizeToolArguments('write_file', { file_text: 'x', text: 'y' })).toEqual({
      file_text: 'x',
      content: 'y',
    });
    expect(normalizeToolArguments('write_file', { text: 'y' })).toEqual({ content: 'y' });
  });

  it('空参数原样返回', () => {
    expect(normalizeToolArguments('Read', {})).toEqual({});
  });
});

describe('buildToolCall', () => {
  const maps = createToolMaps(CODEBUDDY_TOOLS);

  function argsOf(tc: ToolCallPayload | null): Record<string, unknown> {
    return JSON.parse(tc?.function.arguments ?? '{}') as Record<string, unknown>;
  }

  it('标准名映射到客户端真实工具名 + 参数名还原为驼峰', () => {
    const tc = buildToolCall('Write', { file_path: '/a/b.txt', content: 'hi' }, maps);
    expect(tc?.function.name).toBe('write_to_file');
    expect(argsOf(tc)).toEqual({ filePath: '/a/b.txt', content: 'hi' });
    expect(tc?.type).toBe('function');
    expect(tc?.id).toMatch(/^call_[0-9a-f]{24}$/);
  });

  it('别名链 edit_file → SearchReplace → 客户端编辑工具，参数全部归一化', () => {
    const tc = buildToolCall(
      'edit_file',
      { path: '/a/b.txt', search: 'old', replace: 'new' },
      maps,
    );
    expect(tc?.function.name).toBe('replace_in_file');
    expect(argsOf(tc)).toEqual({ filePath: '/a/b.txt', old_str: 'old', new_str: 'new' });
  });

  it('Trae 场景下保留标准名与下划线参数', () => {
    const traeMaps = createToolMaps(TRAE_TOOLS);
    const tc = buildToolCall('write_file', { file_path: '/a/b.txt', content: 'x' }, traeMaps);
    expect(tc?.function.name).toBe('Write');
    expect(argsOf(tc)).toEqual({ file_path: '/a/b.txt', content: 'x' });
  });

  it('⭐ 客户端没有写文件工具时，write_file 保持原名（不伪造成 Write）', () => {
    const memTools: ToolDefinition[] = [
      {
        type: 'function',
        function: {
          name: 'memory_write',
          description: '写记忆',
          parameters: {
            type: 'object',
            properties: {
              content: { type: 'string' },
              scope: { type: 'string' },
              target: { type: 'string' },
              source: { type: 'string' },
            },
            required: ['content'],
          },
        },
      },
    ];
    const tc = buildToolCall(
      'write_file',
      { file_path: '/tmp/a.md', content: 'x' },
      createToolMaps(memTools),
    );

    // 修复前会被无条件改名成 Write，之后 filter 又按语义兜底匹配到 memory_write
    expect(tc?.function.name).toBe('write_file');
  });

  it('IDE 内部工具返回带 error 的调用（避免 AI 无限等结果）', () => {
    const tc = buildToolCall('get_goal', {}, maps);
    expect(tc?.function.name).toBe('get_goal');
    const args = argsOf(tc);
    expect(String(args['error'])).toContain('仅在 Trae IDE 环境中可用');
  });

  it('arguments 是 JSON 字符串时先解析', () => {
    const tc = buildToolCall('read_file', '{"file_path":"/a.txt"}', maps);
    expect(tc?.function.name).toBe('read_file');
    expect(argsOf(tc)).toEqual({ filePath: '/a.txt' });
  });

  it('arguments 无法解析时放进 _raw，不抛异常', () => {
    const tc = buildToolCall('read_file', '{broken', maps);
    expect(argsOf(tc)).toEqual({ _raw: '{broken' });
  });

  it('清理参数值里的 DOM HTML 残留（span / br / NBSP）', () => {
    const tc = buildToolCall(
      'Write',
      { file_path: '/a.txt', content: '<span data-allow-html style="opacity:0.6">x</span><br>y\u00a0z' },
      maps,
    );
    expect(argsOf(tc)['content']).toBe('x\\ny z');
  });

  it('name 为空返回 null', () => {
    expect(buildToolCall('', {})).toBeNull();
    expect(buildToolCall(null, {})).toBeNull();
  });

  it('同一个请求内的映射完全由传入的 maps 决定（无全局串扰）', () => {
    const mapsA = createToolMaps(CODEBUDDY_TOOLS);
    const mapsB = createToolMaps(TRAE_TOOLS);

    const a = buildToolCall('Write', { file_path: '/a', content: 'x' }, mapsA);
    const b = buildToolCall('Write', { file_path: '/a', content: 'x' }, mapsB);

    expect(a?.function.name).toBe('write_to_file');
    expect(b?.function.name).toBe('Write');
  });
});

/**
 * ⭐ 参数名要**以客户端 schema 为准**（2026-10-17 实测报错）：
 * 客户端 `edit_file` 要 `path` / `search` / `replace`，而模型发的是
 * `file_path` / `old_str` / `new_str`（Claude Code 那套，它训练里见得多）→
 * 客户端直接报「未知参数 file_path、old_str、new_str」，两次都失败。
 *
 * 原实现是**朝 Claude 硬映射**（`path → file_path`），对现在的客户端正好反了。
 * 现在：先把模型的名字归到「参数角色」，再取客户端里同角色的那个参数名。
 */
describe('normalizeToolArguments —— 以客户端 schema 为准（参数角色对齐）', () => {
  const editMaps = createToolMaps([
    {
      type: 'function',
      function: {
        name: 'edit_file',
        parameters: { properties: { path: {}, search: {}, replace: {}, replace_all: {} } },
      },
    },
  ]);

  it('⭐ 事故场景：file_path / old_str / new_str → path / search / replace', () => {
    const out = normalizeToolArguments(
      'edit_file',
      { file_path: '/a/b.py', old_str: 'a=1', new_str: 'a=2' },
      editMaps,
    );
    expect(out).toEqual({ path: '/a/b.py', search: 'a=1', replace: 'a=2' });
  });

  it('⭐ 客户端参数叫 path 时，不再被反向改成 file_path（原 bug）', () => {
    const out = normalizeToolArguments('edit_file', { path: '/a', search: 'x', replace: 'y' }, editMaps);
    expect(out).toEqual({ path: '/a', search: 'x', replace: 'y' });
    expect(out['file_path']).toBeUndefined();
  });

  it('客户端用 file_path 的读工具：保持 file_path（不误改）', () => {
    const readMaps = createToolMaps([
      {
        type: 'function',
        function: { name: 'read_file', parameters: { properties: { file_path: {}, limit: {} } } },
      },
    ]);
    expect(normalizeToolArguments('read_file', { file_path: '/x', limit: 30 }, readMaps)).toEqual({
      file_path: '/x',
      limit: 30,
    });
  });

  it('客户端用 path 的读工具：file_path → path', () => {
    const readMaps = createToolMaps([
      {
        type: 'function',
        function: { name: 'read_file', parameters: { properties: { path: {}, limit: {} } } },
      },
    ]);
    expect(normalizeToolArguments('read_file', { file_path: '/x' }, readMaps)).toEqual({ path: '/x' });
  });

  it('没有客户端 schema 时退回旧别名表（保持既有行为）', () => {
    expect(normalizeToolArguments('read_file', { filePath: '/x' })).toEqual({ file_path: '/x' });
  });

  it('认不出的参数名保持原样（不瞎猜）', () => {
    expect(normalizeToolArguments('edit_file', { something_else: 1 }, editMaps)).toEqual({
      something_else: 1,
    });
  });
});
