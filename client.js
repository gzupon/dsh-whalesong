/**
 * 鱼的记忆 · 浏览器半侧（手写 __ModuleLoader__ bundle，无需构建工具）
 *
 * 只做一件事：把封存好的三张卡 + 校验结果 + 循环状态摊出来给人看。
 * 全页只有 GET：没有输入框、没有保存按钮、没有写接口。
 */

window.__ModuleLoader__.load({
  id: 'dsh-fish-memory',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports

    var React = require('react')
    var h = React.createElement
    var useEffect = React.useEffect
    var useState = React.useState

    var API = '/fish/api'

    // ---- 取数（只 GET） ---------------------------------------------------

    function readJson(res) {
      return res.text().then(function (text) {
        var data = null
        try {
          data = text === '' ? null : JSON.parse(text)
        } catch (e) {
          data = null
        }
        if (!res.ok) {
          throw new Error((data && data.error) || ('HTTP ' + res.status))
        }
        return data
      })
    }

    function loadStatus() {
      return fetch(API + '/status', { cache: 'no-store' }).then(readJson)
    }

    function loadChains() {
      return fetch(API + '/cards', { cache: 'no-store' }).then(readJson)
    }

    function apiPost(path, body) {
      return fetch(API + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
      }).then(readJson)
    }

    function errorText(err) {
      return err && err.message ? err.message : String(err)
    }

    function bytesText(bytes) {
      var value = Number(bytes || 0)
      if (value >= 1048576) return (value / 1048576).toFixed(1) + ' MB'
      if (value >= 1024) return (value / 1024).toFixed(1) + ' KB'
      return value + ' B'
    }

    // ---- 样式（继承宿主主题的中性色） -------------------------------------

    var CSS = [
      '.fm-root{display:flex;flex-direction:column;gap:14px;padding:2px 0 24px}',
      '.fm-head{display:flex;flex-wrap:wrap;gap:8px;align-items:center}',
      '.fm-title{font-size:15px;font-weight:600;margin-right:4px}',
      '.fm-badge{font-size:11px;padding:2px 8px;border-radius:999px;border:1px solid rgba(127,127,127,.32);background:rgba(127,127,127,.08)}',
      '.fm-badge.ok{border-color:rgba(88,170,120,.5);background:rgba(88,170,120,.14)}',
      '.fm-badge.bad{border-color:rgba(220,90,90,.55);background:rgba(220,90,90,.15)}',
      '.fm-card{border:1px solid rgba(127,127,127,.22);border-radius:12px;padding:12px 14px;display:flex;flex-direction:column;gap:9px;background:rgba(127,127,127,.035)}',
      '.fm-card h3{font-size:13px;font-weight:600;margin:0;display:flex;gap:8px;align-items:baseline;flex-wrap:wrap}',
      '.fm-muted{font-size:11.5px;opacity:.62}',
      '.fm-row{display:flex;flex-direction:column;gap:6px}',
      '.fm-item{display:flex;gap:8px;align-items:flex-start;font-size:12.5px;line-height:1.55}',
      '.fm-item .k{flex:0 0 auto;font-size:11px;opacity:.62;padding-top:1px;min-width:52px}',
      '.fm-item .v{flex:1 1 auto;word-break:break-word}',
      '.fm-bar{position:relative;height:4px;border-radius:999px;background:rgba(127,127,127,.2);overflow:hidden;margin-top:3px}',
      '.fm-bar span{position:absolute;left:0;top:0;bottom:0;border-radius:999px;background:rgba(110,160,255,.75)}',
      '.fm-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(96px,1fr));gap:8px}',
      '.fm-cell{border:1px solid rgba(127,127,127,.18);border-radius:9px;padding:7px 9px;font-size:11.5px;display:flex;flex-direction:column;gap:4px}',
      '.fm-cell b{font-size:14px;font-weight:600}',
      '.fm-code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:10.5px;opacity:.75;word-break:break-all}',
      '.fm-note{font-size:11.5px;line-height:1.6;padding:8px 10px;border-radius:8px;border:1px solid rgba(120,170,255,.28);background:rgba(120,170,255,.1)}',
      '.fm-note.err{border-color:rgba(220,90,90,.45);background:rgba(220,90,90,.12)}',
      '.fm-hr{height:1px;background:rgba(127,127,127,.18);margin:2px 0}',
      '.fm-btn{padding:5px 10px;border-radius:8px;border:1px solid rgba(127,127,127,.34);background:transparent;color:inherit;font:inherit;font-size:11.5px;cursor:pointer}',
      '.fm-btn[disabled]{opacity:.5;cursor:not-allowed}',
      '.fm-primary{border-color:rgba(110,160,255,.55);background:rgba(110,160,255,.16);font-weight:500}',
      '.fm-area{width:100%;box-sizing:border-box;min-height:150px;resize:vertical;font:inherit;font-size:12.5px;line-height:1.6;padding:8px 10px;border-radius:8px;border:1px solid rgba(127,127,127,.34);background:transparent;color:inherit;outline:none}',
      '.fm-seed{gap:10px}',
      '.fm-pack{display:flex;gap:10px;align-items:flex-start;justify-content:space-between;border:1px solid rgba(127,127,127,.18);border-radius:10px;padding:9px 11px;flex-wrap:wrap}',
      '.fm-pack.on{border-color:rgba(88,170,120,.5);background:rgba(88,170,120,.08)}',
      '.fm-pack.off{opacity:.62}',
      '.fm-pack .meta{display:flex;flex-direction:column;gap:3px;min-width:0;flex:1 1 220px}',
      '.fm-pack .btns{display:flex;gap:6px;flex-wrap:wrap}',
      '.fm-tag{font-size:10.5px;padding:1px 7px;border-radius:999px;border:1px solid rgba(127,127,127,.3);opacity:.8}',
      '.fm-input{width:100%;box-sizing:border-box;padding:6px 9px;border-radius:8px;border:1px solid rgba(127,127,127,.34);background:transparent;color:inherit;font:inherit;font-size:12.5px;outline:none}',
      '.fm-list{display:flex;flex-direction:column;gap:7px;max-height:320px;overflow:auto}',
    ].join('')

    // ---- 小组件 -----------------------------------------------------------

    function Badge(props) {
      return h('span', { className: 'fm-badge' + (props.tone ? ' ' + props.tone : '') }, props.children)
    }

    function Item(props) {
      return h(
        'div',
        { className: 'fm-item' },
        h('span', { className: 'k' }, props.label || ''),
        h('span', { className: 'v' }, props.children),
      )
    }

    function Clarity(props) {
      var value = Math.max(0, Math.min(100, Number(props.value || 0)))
      return h(
        'div',
        null,
        h('div', { className: 'fm-bar' }, h('span', { style: { width: value + '%' } })),
        h('div', { className: 'fm-muted' }, '清晰度 ' + value + ' · ' + (props.stage || '')),
      )
    }

    function Section(props) {
      return h(
        'div',
        { className: 'fm-card' },
        h('h3', null, props.title, props.meta ? h('span', { className: 'fm-muted' }, props.meta) : null),
        props.children,
      )
    }

    function ChainList(props) {
      var rows = (props.versions || []).slice().reverse()
      if (rows.length === 0) return h('div', { className: 'fm-muted' }, '还没有版本。')
      return h(
        'div',
        { className: 'fm-list' },
        rows.map(function (row) {
          return h(
            'div',
            { key: props.kind + '-' + row.version, className: 'fm-item' },
            h('span', { className: 'k' }, 'v' + row.version),
            h(
              'span',
              { className: 'v' },
              h('div', { className: 'fm-code' }, (row.hash || '').slice(0, 32)),
              h('div', { className: 'fm-muted' }, (row.ok ? '封条对得上' : '封条对不上') + ' · ' + (row.createdAt || '')),
            ),
          )
        }),
      )
    }

    function substrateBlock(memory) {
      if (!memory || !memory.substrate) return null
      return h(
        'div',
        { className: 'fm-grid' },
        memory.substrate.map(function (row) {
          return h(
            'div',
            { key: row.dim, className: 'fm-cell' },
            h('span', null, row.label),
            h('b', null, String(row.value)),
          )
        }),
      )
    }

    function cardBlocks(payload) {
      if (!payload) return h('div', { className: 'fm-muted' }, '还没有这张卡。')
      var blocks = []
      if (payload.identity) {
        blocks.push(
          h(
            Section,
            { key: 'identity', title: '身份认知', meta: payload.identity.summary || '' },
            (payload.identity.anchors || []).map(function (row) {
              return h(Item, { key: row.key, label: row.key }, row.text)
            }),
          ),
        )
      }
      var segs = [
        ['values', '价值体系'],
        ['cognition', '认知模式'],
        ['behavior', '行为模式'],
      ]
      for (var i = 0; i < segs.length; i++) {
        var key = segs[i][0]
        var label = segs[i][1]
        var rows = payload[key]
        if (!rows) continue
        blocks.push(
          h(
            Section,
            { key: key, title: label, meta: rows.length + ' 条' },
            rows.length === 0
              ? h('div', { className: 'fm-muted' }, '空')
              : rows.map(function (row, index) {
                  return h(Item, { key: key + index, label: row.key }, row.text)
                }),
          ),
        )
      }
      return blocks
    }

    function characterBlocks(payload) {
      if (!payload) return h('div', { className: 'fm-muted' }, '还没有这张卡。')
      var blocks = []
      blocks.push(
        h(
          Section,
          { key: 'traits', title: '性格特征', meta: (payload.traits || []).length + ' 条' },
          (payload.traits || []).map(function (row) {
            return h(Item, { key: row.key, label: row.dim || row.key }, row.text + '（强度 ' + row.strength + '）')
          }),
        ),
      )
      blocks.push(
        h(
          Section,
          { key: 'emotions', title: '情绪倾向', meta: (payload.emotions || []).length + ' 条' },
          (payload.emotions || []).map(function (row) {
            return h(Item, { key: row.key, label: row.trigger }, row.response)
          }),
        ),
      )
      var speech = payload.speech || {}
      blocks.push(
        h(
          Section,
          { key: 'speech', title: '交流习惯', meta: '句长约 ' + (speech.sentenceLength || '?') + ' 字' },
          h(Item, { label: '语气' }, speech.style || ''),
          h(Item, { label: '标点' }, speech.punctuation || ''),
          h(Item, { label: '分条' }, '一次最多 ' + (speech.maxParts || 4) + ' 条'),
          h(Item, { label: '口头禅' }, (speech.catchphrases || []).length > 0 ? (speech.catchphrases || []).join(' / ') : '没记'),
        ),
      )
      blocks.push(
        h(
          Section,
          { key: 'decisions', title: '决策倾向', meta: (payload.decisions || []).length + ' 条' },
          (payload.decisions || []).map(function (row) {
            return h(Item, { key: row.key, label: row.kind || '倾向' }, row.rule)
          }),
        ),
      )
      return blocks
    }

    /**
     * 一次性人设入口：只在「还没建卡」时出现。
     * 建完卡服务端会永久 409，这个组件也就再不会被渲染出来。
     */
    function SeedCard(props) {
      var state = useState({ text: '', busy: false, error: null })
      var view = state[0]
      var setView = state[1]

      function submit() {
        if (view.busy) return
        var text = String(view.text || '')
        if (!text.trim()) {
          setView({ text: text, busy: false, error: '人设是空的，写点再交。' })
          return
        }
        setView({ text: text, busy: true, error: null })
        fetch('/fish/api/seed', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ personaText: text }),
        })
          .then(readJson)
          .then(function () {
            setView({ text: '', busy: false, error: null })
            if (props.onDone) props.onDone()
          })
          .catch(function (err) {
            setView({ text: text, busy: false, error: '建卡没成：' + errorText(err) })
          })
      }

      return h(
        'div',
        { className: 'fm-card fm-seed' },
        h('h3', null, '人设载入（经此一次）'),
        h('div', { className: 'fm-muted' }, '这段文字会被解析成三张卡并立刻封存：记忆卡 → 人格卡 → 性格卡。'),
        h('textarea', {
          className: 'fm-area',
          rows: 10,
          placeholder: '把人设贴在这儿：我是谁 / 底色 / 人味 / 说话 / 主人 / 边界 …',
          value: view.text,
          disabled: view.busy,
          onChange: function (event) {
            setView({ text: event.target.value, busy: view.busy, error: view.error })
          },
        }),
        h(
          'div',
          { className: 'fm-row', style: { flexDirection: 'row', alignItems: 'center', gap: '10px' } },
          h(
            'button',
            { className: 'fm-btn fm-primary', onClick: submit, disabled: view.busy || !String(view.text || '').trim() },
            view.busy ? '建卡中…' : '建卡（只此一次）',
          ),
          h('span', { className: 'fm-muted' }, String(view.text || '').length + ' 字'),
        ),
        view.error ? h('div', { className: 'fm-note err' }, view.error) : null,
        h(
          'div',
          { className: 'fm-note' },
          '交完就变成第一个人设包（记忆卡 → 人格卡 → 性格卡 当场封存）。之后想换人设，用下面的「人设包」区新建或切换；也可以把同一段文字写进 ',
          h('span', { className: 'fm-code' }, 'persona.input.txt'),
          ' 再重启。',
        ),
      )
    }

    /** 人设包管理：新建 / 切换 / 废弃 / 恢复 / 删除。卡片本身永远不可改。 */
    function PacksCard(props) {
      var packs = props.packs || { packs: [], total: 0, usable: 0 }
      var state = useState({ busy: false, error: null, creating: false, name: '', text: '' })
      var view = state[0]
      var setView = state[1]

      function act(path, body, label) {
        if (view.busy) return
        setView({ busy: true, error: null, creating: view.creating, name: view.name, text: view.text })
        apiPost(path, body)
          .then(function () {
            setView({ busy: false, error: null, creating: false, name: '', text: '' })
            if (props.onChanged) props.onChanged()
          })
          .catch(function (err) {
            setView({ busy: false, error: label + '没成：' + errorText(err), creating: view.creating, name: view.name, text: view.text })
          })
      }

      function versionsText(row) {
        var v = row.versions || {}
        return (
          '记忆 ' + (v.memory ? 'v' + v.memory.version : '—') +
          ' · 人格 ' + (v.persona ? 'v' + v.persona.version : '—') +
          ' · 性格 ' + (v.character ? 'v' + v.character.version : '—') +
          ' · 人设 ' + (row.personaChars || 0) + ' 字'
        )
      }

      var rows = (packs.packs || []).map(function (row) {
        return h(
          'div',
          { key: row.id, className: 'fm-pack' + (row.active ? ' on' : row.archived ? ' off' : '') },
          h(
            'div',
            { className: 'meta' },
            h(
              'div',
              { className: 'fm-item', style: { gap: '6px', alignItems: 'baseline' } },
              h('span', { className: 'v', style: { fontWeight: 500 } }, row.name),
              row.active ? h('span', { className: 'fm-tag' }, '当前') : null,
              row.archived ? h('span', { className: 'fm-tag' }, '已废弃') : null,
            ),
            h('div', { className: 'fm-muted' }, versionsText(row)),
            h('div', { className: 'fm-code' }, row.id),
          ),
          h(
            'div',
            { className: 'btns' },
            row.active
              ? null
              : h(
                  'button',
                  {
                    className: 'fm-btn',
                    disabled: view.busy || row.archived,
                    onClick: function () {
                      act('/packs/switch', { id: row.id }, '切换')
                    },
                  },
                  '切换',
                ),
            row.archived
              ? h(
                  'button',
                  {
                    className: 'fm-btn',
                    disabled: view.busy,
                    onClick: function () {
                      act('/packs/restore', { id: row.id }, '恢复')
                    },
                  },
                  '恢复',
                )
              : h(
                  'button',
                  {
                    className: 'fm-btn',
                    disabled: view.busy || row.active,
                    onClick: function () {
                      act('/packs/archive', { id: row.id }, '废弃')
                    },
                  },
                  '废弃',
                ),
            h(
              'button',
              {
                className: 'fm-btn',
                disabled: view.busy || row.active,
                onClick: function () {
                  if (window.confirm && !window.confirm('删除「' + row.name + '」？会挪进 _trash，不真删。')) return
                  act('/packs/delete', { id: row.id }, '删除')
                },
              },
              '删除',
            ),
          ),
        )
      })

      var creator = view.creating
        ? h(
            'div',
            { className: 'fm-row', style: { gap: '8px' } },
            h('input', {
              className: 'fm-input',
              placeholder: '给人设起个名字（可空）',
              value: view.name,
              disabled: view.busy,
              onChange: function (event) {
                setView({ busy: view.busy, error: view.error, creating: true, name: event.target.value, text: view.text })
              },
            }),
            h('textarea', {
              className: 'fm-area',
              rows: 10,
              placeholder: '新人设正文：我是谁 / 底色 / 人味 / 说话 / 主人 / 边界 …',
              value: view.text,
              disabled: view.busy,
              onChange: function (event) {
                setView({ busy: view.busy, error: view.error, creating: true, name: view.name, text: event.target.value })
              },
            }),
            h(
              'div',
              { className: 'fm-row', style: { flexDirection: 'row', alignItems: 'center', gap: '10px' } },
              h(
                'button',
                {
                  className: 'fm-btn fm-primary',
                  disabled: view.busy || !String(view.text || '').trim(),
                  onClick: function () {
                    act('/packs', { name: view.name, personaText: view.text }, '新建')
                  },
                },
                view.busy ? '建卡中…' : '创建并切换',
              ),
              h('span', { className: 'fm-muted' }, String(view.text || '').length + ' 字'),
              h(
                'button',
                {
                  className: 'fm-btn',
                  disabled: view.busy,
                  onClick: function () {
                    setView({ busy: false, error: null, creating: false, name: view.name, text: view.text })
                  },
                },
                '取消',
              ),
            ),
          )
        : null

      return h(
        'div',
        { className: 'fm-card' },
        h(
          'h3',
          null,
          '人设包',
          h('span', { className: 'fm-muted' }, (packs.total || 0) + ' 套 · 可用 ' + (packs.usable || 0)),
          h(
            'button',
            {
              className: 'fm-btn',
              style: { marginLeft: 'auto' },
              disabled: view.busy,
              onClick: function () {
                setView({ busy: false, error: null, creating: !view.creating, name: view.name, text: view.text })
              },
            },
            view.creating ? '收起' : '新建人设',
          ),
        ),
        h(
          'div',
          { className: 'fm-muted' },
          '每套人设是独立目录：卡片、事件、记忆、策略、审计各存一份，物理上不共享。切换只换「当前用哪套」。',
        ),
        rows.length > 0 ? h('div', { className: 'fm-list' }, rows) : h('div', { className: 'fm-muted' }, '还没有人设包。'),
        creator,
        view.error ? h('div', { className: 'fm-note err' }, view.error) : null,
        h('div', { className: 'fm-note' }, '当前包不能废弃/删除（先切到别的包）。删除只是挪进 _trash，手滑还能捞回来。'),
      )
    }

    /** 回收站：只在里面有东西时出现。 */
    function TrashCard(props) {
      var state = useState({ busy: false, error: null })
      var view = state[0]
      var setView = state[1]
      var trash = props.trash || { count: 0, bytes: 0 }

      function purge() {
        if (view.busy) return
        if (window.confirm && !window.confirm('清空回收站？' + (trash.count || 0) + ' 个被删的人设包会被彻底删除，不能恢复。')) return
        setView({ busy: true, error: null })
        apiPost('/trash/purge', {})
          .then(function () {
            setView({ busy: false, error: null })
            if (props.onChanged) props.onChanged()
          })
          .catch(function (err) {
            setView({ busy: false, error: '清空没成：' + errorText(err) })
          })
      }

      return h(
        'div',
        { className: 'fm-card' },
        h(
          'h3',
          null,
          '回收站',
          h('span', { className: 'fm-muted' }, (trash.count || 0) + ' 个 · ' + bytesText(trash.bytes)),
        ),
        h('div', { className: 'fm-muted' }, '删掉的人设包停在这儿。清空之后就真没了。'),
        h(
          'div',
          { className: 'fm-row', style: { flexDirection: 'row', alignItems: 'center', gap: '10px' } },
          h('button', { className: 'fm-btn', disabled: view.busy, onClick: purge }, view.busy ? '清理中…' : '清空回收站'),
          h('span', { className: 'fm-muted' }, trash.oldestAt ? '最早 ' + trash.oldestAt : ''),
        ),
        view.error ? h('div', { className: 'fm-note err' }, view.error) : null,
      )
    }

    /** 旧数据迁移：扫描 → 导入。导入只新建包，不动现有的。 */
    function MigrateCard(props) {
      var state = useState({ scanning: false, scan: null, busyId: null, error: null })
      var view = state[0]
      var setView = state[1]

      function scan() {
        setView({ scanning: true, scan: view.scan, busyId: null, error: null })
        fetch(API + '/migrate/scan', { cache: 'no-store' })
          .then(readJson)
          .then(function (data) {
            setView({ scanning: false, scan: data, busyId: null, error: null })
          })
          .catch(function (err) {
            setView({ scanning: false, scan: null, busyId: null, error: '扫描没成：' + errorText(err) })
          })
      }

      function importOne(id) {
        if (view.busyId) return
        setView({ scanning: false, scan: view.scan, busyId: id, error: null })
        apiPost('/migrate', { id: id })
          .then(function () {
            setView({ scanning: false, scan: null, busyId: null, error: null })
            if (props.onChanged) props.onChanged()
          })
          .catch(function (err) {
            setView({ scanning: false, scan: view.scan, busyId: null, error: '导入没成：' + errorText(err) })
          })
      }

      var list = view.scan && view.scan.candidates ? view.scan.candidates : []

      return h(
        'div',
        { className: 'fm-card' },
        h(
          'h3',
          null,
          '旧数据迁移',
          h(
            'button',
            { className: 'fm-btn', style: { marginLeft: 'auto' }, disabled: view.scanning, onClick: scan },
            view.scanning ? '扫描中…' : view.scan ? '重新扫描' : '扫描旧数据',
          ),
        ),
        h(
          'div',
          { className: 'fm-muted' },
          '扫 surfcore-port 的人设、surfcore 的角色包、self-core 的投影 md。SQLite 不解析，只有库的会标成导不了。导入一律新建人设包，不动现有的。',
        ),
        view.scan && list.length === 0 ? h('div', { className: 'fm-muted' }, '没发现可迁移的旧数据。') : null,
        list.map(function (candidate) {
          return h(
            'div',
            { key: candidate.id, className: 'fm-pack' + (candidate.importable ? '' : ' off') },
            h(
              'div',
              { className: 'meta' },
              h(
                'div',
                { className: 'fm-item', style: { gap: '6px', alignItems: 'baseline' } },
                h('span', { className: 'v', style: { fontWeight: 500 } }, candidate.label),
                h('span', { className: 'fm-tag' }, candidate.importable ? '可导入' : '导不了'),
              ),
              h(
                'div',
                { className: 'fm-muted' },
                '人设 ' + (candidate.personaChars || 0) + ' 字 · 旧记忆 ' + (candidate.memoryCount || 0) + ' 条 · ' + bytesText(candidate.bytes),
              ),
              h('div', { className: 'fm-muted' }, candidate.note || ''),
            ),
            h(
              'div',
              { className: 'btns' },
              h(
                'button',
                {
                  className: 'fm-btn fm-primary',
                  disabled: !candidate.importable || view.busyId !== null,
                  onClick: function () {
                    importOne(candidate.id)
                  },
                },
                view.busyId === candidate.id ? '导入中…' : '导入',
              ),
            ),
          )
        }),
        view.error ? h('div', { className: 'fm-note err' }, view.error) : null,
      )
    }

    // ---- 主页面 -----------------------------------------------------------

    function FishMemoryPage() {
      var state = useState({ loading: true, error: null, status: null, chains: null, trash: null })
      var view = state[0]
      var setView = state[1]
      var fishState = useState({ busy: false, msg: null })
      var fishView = fishState[0]
      var setFishView = fishState[1]

      function refresh() {
        setView(function (prev) {
          return { loading: true, error: null, status: prev.status, chains: prev.chains, trash: prev.trash }
        })
        Promise.all([
          loadStatus(),
          loadChains().catch(function () {
            return null
          }),
          fetch(API + '/trash', { cache: 'no-store' })
            .then(readJson)
            .catch(function () {
              return null
            }),
        ])
          .then(function (results) {
            setView({ loading: false, error: null, status: results[0], chains: results[1], trash: results[2] })
          })
          .catch(function (err) {
            setView({ loading: false, error: errorText(err), status: null, chains: null, trash: null })
          })
      }

      useEffect(function () {
        refresh()
      }, [])

      function readFishNow() {
        if (fishView.busy) return
        setFishView({ busy: true, msg: null })
        apiPost('/read-fish', {})
          .then(function (result) {
            setFishView({
              busy: false,
              msg:
                result && result.ok
                  ? '读了 ' + (result.read || 0) + ' 条，入库 ' + (result.imported || 0) + ' 条，跳过 ' + (result.skipped || 0) + ' 条'
                  : '没读成：' + ((result && result.reason) || '未知'),
            })
            refresh()
          })
          .catch(function (err) {
            setFishView({ busy: false, msg: '没读成：' + errorText(err) })
          })
      }

      var status = view.status
      var readFish = (status && status.readFish) || { enabled: false, file: null, cursor: {}, source: { exists: false }, intervalMs: 900000 }

      var head = h(
        'div',
        { className: 'fm-head' },
        h('span', { className: 'fm-title' }, '鱼的记忆'),
        status
          ? h(Badge, { tone: status.initialized ? 'ok' : '' }, status.initialized ? '已封存' : '未初始化')
          : null,
        status && status.pack ? h(Badge, null, status.pack.name || status.pack.id) : null,
        status ? h(Badge, { tone: status.verified ? 'ok' : 'bad' }, status.verified ? '校验通过' : '校验失败') : null,
        status && status.dead ? h(Badge, { tone: 'bad' }, '死档') : null,
        status ? h(Badge, null, '只读') : null,
        h(
          'button',
          { className: 'fm-btn', onClick: refresh, disabled: view.loading },
          view.loading ? '读取中…' : '刷新',
        ),
      )

      if (view.error) {
        return h(
          'div',
          { className: 'fm-root' },
          head,
          h('div', { className: 'fm-note err' }, '读不到状态：' + view.error),
        )
      }

      if (!status) {
        return h(
          'div',
          { className: 'fm-root' },
          head,
          h('div', { className: 'fm-note' }, '正在读取封存的卡片…'),
        )
      }

      var body = []

      if (!status.initialized && (!status.packs || status.packs.total === 0)) {
        body.push(h(SeedCard, { key: 'seed', onDone: refresh }))
      }

      if (status.packs && status.packs.total > 0) {
        body.push(h(PacksCard, { key: 'packs', packs: status.packs, onChanged: refresh }))
      }

      if (view.trash && view.trash.count > 0) {
        body.push(h(TrashCard, { key: 'trash', trash: view.trash, onChanged: refresh }))
      }

      body.push(h(MigrateCard, { key: 'migrate', onChanged: refresh }))

      if (status.dead) {
        body.push(
          h(
            'div',
            { className: 'fm-note err' },
            '检测到死档：' + (status.dead.kind || '?') + ' v' + (status.dead.version || '?') +
              ' 的封条对不上（' + status.dead.reason + '）。该版本不再注入，原文件没有被覆盖。',
          ),
        )
      }

      // 人设
      body.push(
        h(
          Section,
          { title: '人设（用户输入，只读）', key: 'persona', meta: status.persona ? status.persona.summary : '无' },
          h('div', { className: 'fm-code' }, status.persona ? status.persona.hash.slice(0, 32) : '—'),
          h('div', { className: 'fm-muted' }, status.persona ? status.persona.chars + ' 字' : ''),
        ),
      )

      // 循环
      var cycle = status.cycle || {}
      body.push(
        h(
          Section,
          { title: '成长循环', key: 'cycle', meta: '每 ' + Math.round((cycle.intervalMs || 0) / 3600000) + ' 小时一跳' },
          h(
            'div',
            { className: 'fm-grid' },
            h('div', { className: 'fm-cell' }, h('span', null, '已完成轮次'), h('b', null, String(cycle.cycles || 0))),
            h('div', { className: 'fm-cell' }, h('span', null, '待写回'), h('b', null, cycle.pending ? '1' : '0')),
            h('div', { className: 'fm-cell' }, h('span', null, '工单'), h('b', null, String(status.tickets.open || 0))),
            h('div', { className: 'fm-cell' }, h('span', null, '策略版本'), h('b', null, 'v' + (status.policy ? status.policy.version : '-'))),
          ),
          h(Item, { label: '上一跳' }, cycle.lastTickAt || '还没跑过'),
          h(Item, { label: '下一次' }, cycle.nextAt || '—'),
          h(Item, { label: '事件' }, (status.events.total || 0) + ' 条'),
        ),
      )

      // 记忆卡
      if (status.memory) {
        var stats = status.memory.stats || {}
        body.push(
          h(
            Section,
            {
              title: '记忆卡',
              key: 'memory',
              meta: 'v' + (status.cards.memory ? status.cards.memory.version : '?') + ' · ' + (stats.memories || 0) + ' 条',
            },
            h(
              'div',
              { className: 'fm-grid' },
              h('div', { className: 'fm-cell' }, h('span', null, '活跃'), h('b', null, String(stats.active || 0))),
              h('div', { className: 'fm-cell' }, h('span', null, '已归档'), h('b', null, String(stats.archived || 0))),
              h('div', { className: 'fm-cell' }, h('span', null, '钉住'), h('b', null, String(stats.pinned || 0))),
              h('div', { className: 'fm-cell' }, h('span', null, '观察'), h('b', null, String(stats.observations || 0))),
            ),
            h('div', { className: 'fm-hr' }),
            h('div', { className: 'fm-muted' }, '人格基质'),
            substrateBlock(status.memory),
            h('div', { className: 'fm-hr' }),
            h('div', { className: 'fm-muted' }, '最近记得（清晰度高的在前）'),
            h(
              'div',
              { className: 'fm-list' },
              (status.memory.recent || []).map(function (row) {
                return h(
                  'div',
                  { key: row.id, className: 'fm-row' },
                  h('div', { className: 'fm-item' }, h('span', { className: 'v' }, row.text)),
                  h(Clarity, { value: row.clarity, stage: row.pinned ? '钉住' : '' }),
                )
              }),
            ),
            h('div', { className: 'fm-hr' }),
            h('div', { className: 'fm-muted' }, '记忆事件'),
            (status.memory.events || []).length === 0
              ? h('div', { className: 'fm-muted' }, '空')
              : (status.memory.events || []).map(function (row) {
                  return h(Item, { key: row.id, label: row.source || '事件' }, row.text)
                }),
          ),
        )
      }

      // 人格卡 / 性格卡
      if (status.cards.persona) {
        body.push(
          h(
            'div',
            { className: 'fm-root', key: 'persona-card' },
            h(
              'div',
              { className: 'fm-head' },
              h('span', { className: 'fm-title' }, '人格卡 v' + status.cards.persona.version),
              h(Badge, null, status.cards.persona.summary || ''),
            ),
            cardBlocks(status.cards.persona.payload),
          ),
        )
      }

      if (status.cards.character) {
        body.push(
          h(
            'div',
            { className: 'fm-root', key: 'character-card' },
            h(
              'div',
              { className: 'fm-head' },
              h('span', { className: 'fm-title' }, '性格卡 v' + status.cards.character.version),
              h(Badge, null, status.cards.character.summary || ''),
            ),
            characterBlocks(status.cards.character.payload),
          ),
        )
      }

      // 封存链
      if (view.chains) {
        var kinds = view.chains.kinds || []
        body.push(
          h(
            Section,
            { key: 'chains', title: '封存链（每版一份，旧版不删）', meta: kinds.reduce(function (sum, item) { return sum + (item.versions || []).length }, 0) + ' 版' },
            kinds.map(function (item) {
              return h(
                'div',
                { key: item.kind },
                h('div', { className: 'fm-muted', style: { margin: '6px 0 2px' } }, item.label),
                h(ChainList, { kind: item.kind, versions: item.versions }),
              )
            }),
          ),
        )
      }

      // 审计
      body.push(
        h(
          Section,
          { key: 'audit', title: '审计（最近 20 条）', meta: '只记元数据' },
          (status.audit || []).length === 0
            ? h('div', { className: 'fm-muted' }, '空')
            : (status.audit || []).map(function (row, index) {
                return h(
                  Item,
                  { key: 'audit-' + index, label: row.action || '?' },
                  (row.ok === false ? '✗ ' : '✓ ') + (row.reason || row.decision || row.by || '') + ' · ' + (row.at || ''),
                )
              }),
        ),
      )

      body.push(
        h(
          Section,
          { title: '读取大肥鱼', meta: readFish.enabled ? ((readFish.cursor && readFish.cursor.imported) ? '累计 ' + readFish.cursor.imported + ' 条' : '还没读过') : '未配置' },
          h(Item, { label: '源文件' }, readFish.file || '未配置（fishSourceFile）'),
          h(
            Item,
            { label: '文件状态' },
            readFish.source && readFish.source.exists
              ? Math.round((readFish.source.size || 0) / 1024) + ' KB · 最后修改 ' + String(readFish.source.modifiedAt || '').slice(0, 16).replace('T', ' ')
              : '读不到这个文件',
          ),
          h(Item, { label: '上次读取' }, String((readFish.cursor && readFish.cursor.lastRunAt) || '还没读过').slice(0, 19).replace('T', ' ')),
          h(
            Item,
            { label: '游标' },
            '第 ' + ((readFish.cursor && readFish.cursor.offset) || 0) + ' 字节 · 已入库 ' + ((readFish.cursor && readFish.cursor.imported) || 0) + ' 条 · 跳过 ' + ((readFish.cursor && readFish.cursor.skipped) || 0) + ' 条',
          ),
          h(
            'div',
            { className: 'fm-row', style: { flexDirection: 'row', gap: '10px', alignItems: 'center' } },
            h('button', { className: 'fm-btn fm-primary', disabled: fishView.busy, onClick: readFishNow }, fishView.busy ? '读取中…' : '立刻读一次'),
            h('span', { className: 'fm-muted' }, '每 ' + Math.round((readFish.intervalMs || 900000) / 60000) + ' 分钟自动读一次（只读源文件，不写它）'),
          ),
          fishView.msg ? h('div', { className: 'fm-muted' }, fishView.msg) : null,
        ),
      )

      body.push(
        h(
          'div',
          { className: 'fm-note' },
          '卡片本身永远不可改：写入只走记忆角色的 fish_revise，手改文件会被复算成死档。'
            + '这一页能动的只有「用哪套人设」——新建、切换、废弃、删包，都不碰已封存的卡片。'
            + '记忆怎么分层、逐字回溯、审计流、热度话题、最高指令，都在旁边的「鱼的记忆 · 记忆系统」页。',
        ),
      )

      return h('div', { className: 'fm-root' }, head, body)
    }

    class Boundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }
      static getDerivedStateFromError(error) {
        return { error: error }
      }
      render() {
        if (this.state.error) {
          return h(
            'div',
            { className: 'fm-root' },
            h('div', { className: 'fm-note err' }, '页面渲染出错：' + errorText(this.state.error)),
          )
        }
        return this.props.children
      }
    }

    // ---- 二级页面：记忆系统 -----------------------------------------------

    /**
     * 主页面管的是「这套人设长什么样」；这一页管的是「记忆怎么流转」：
     * 四层分布、逐字回溯、审计流、热度话题、最高指令。
     */
    function MemorySystemPage() {
      var state = useState({
        loading: true,
        error: null,
        status: null,
        query: '',
        searching: false,
        hits: null,
        rebuildBusy: false,
        rebuildMsg: null,
        changes: null,
        changesMsg: null,
        decideBusy: '',
        cross: null,
        crossMsg: '',
      })
      var view = state[0]
      var setView = state[1]

      function patch(partial) {
        setView(function (prev) {
          var next = {}
          for (var key in prev) next[key] = prev[key]
          for (var key2 in partial) next[key2] = partial[key2]
          return next
        })
      }

      function load() {
        patch({ loading: true, error: null })
        fetch(API + '/status', { cache: 'no-store' })
          .then(readJson)
          .then(function (status) {
            patch({ loading: false, error: null, status: status })
          })
          .catch(function (err) {
            patch({ loading: false, error: errorText(err) })
          })
      }

      function loadChanges() {
        fetch(API + '/contract/changes', { cache: 'no-store' })
          .then(readJson)
          .then(function (data) {
            patch({ changes: data })
          })
          .catch(function (err) {
            patch({ changes: { items: [], pending: 0, error: errorText(err) } })
          })
      }

      function decide(id, approve) {
        if (view.decideBusy) return
        patch({ decideBusy: id })
        apiPost('/contract/changes/decide', { id: id, approve: approve })
          .then(function (result) {
            patch({
              decideBusy: '',
              changesMsg: result && result.ok ? (approve ? '已批准（人格卡不会自动改）' : '已拒绝') : '没成功：' + ((result && result.reason) || '未知'),
            })
            load()
            loadChanges()
          })
          .catch(function (err) {
            patch({ decideBusy: '', changesMsg: '没成功：' + errorText(err) })
          })
      }

      function loadCross() {
        fetch(API + '/contract/cross-persona', { cache: 'no-store' })
          .then(readJson)
          .then(function (data) {
            patch({ cross: data })
          })
          .catch(function (err) {
            patch({ cross: { pending: [], tokens: [], error: errorText(err) } })
          })
      }

      function applyChange(id) {
        if (view.decideBusy) return
        patch({ decideBusy: id })
        apiPost('/contract/apply', { id: id })
          .then(function (result) {
            patch({
              decideBusy: '',
              changesMsg: result && result.ok ? '已落地：卡片升到 v' + (result.card && result.card.newVersion) : '没成：' + ((result && result.reason) || '未知'),
            })
            load()
            loadChanges()
          })
          .catch(function (err) {
            patch({ decideBusy: '', changesMsg: '没成：' + errorText(err) })
          })
      }

      function decideCross(id, approve) {
        patch({ decideBusy: id })
        apiPost('/contract/cross-persona/confirm', { requestId: id, approve: approve })
          .then(function (result) {
            patch({ decideBusy: '', crossMsg: result && result.ok ? (approve ? '已发一张令牌（10 分钟、一次性）' : '已拒绝') : '没成：' + ((result && result.reason) || '未知') })
            loadCross()
          })
          .catch(function (err) {
            patch({ decideBusy: '', crossMsg: '没成：' + errorText(err) })
          })
      }

      useEffect(function () {
        load()
        loadChanges()
        loadCross()
      }, [])

      function search() {
        var q = String(view.query || '').trim()
        if (!q || view.searching) return
        patch({ searching: true, hits: null })
        fetch(API + '/verbatim?limit=10&q=' + encodeURIComponent(q), { cache: 'no-store' })
          .then(readJson)
          .then(function (data) {
            patch({ searching: false, hits: data })
          })
          .catch(function (err) {
            patch({ searching: false, hits: { total: 0, hits: [], error: errorText(err) } })
          })
      }

      function rebuild() {
        if (view.rebuildBusy) return
        patch({ rebuildBusy: true, rebuildMsg: null })
        apiPost('/agents/rebuild', {})
          .then(function (result) {
            patch({ rebuildBusy: false, rebuildMsg: result.changed ? '已重写 AGENTS.md（旧版有备份）' : '内容没变，没有动文件' })
            load()
          })
          .catch(function (err) {
            patch({ rebuildBusy: false, rebuildMsg: '重建没成：' + errorText(err) })
          })
      }

      var status = view.status
      if (view.error) {
        return h('div', { className: 'fm-root' }, h('div', { className: 'fm-note err' }, '读不到状态：' + view.error))
      }
      if (!status) {
        return h('div', { className: 'fm-root' }, h('div', { className: 'fm-note' }, '正在读取记忆系统状态…'))
      }

      var stats = (status.layers && status.layers.stats) || {}
      var L0 = stats.L0 || { count: 0, chars: 0 }
      var L1 = stats.L1 || { count: 0, chars: 0 }
      var L2 = stats.L2 || { count: 0, chars: 0, days: 0 }
      var L3 = stats.L3 || { files: 0, lines: 0, bytes: 0, sessions: 0 }
      var archive = status.archive || {}
      var topics = status.topics || { top: [], size: 0 }
      var actions = status.actions || []
      var agents = status.agents || {}
      var changes = view.changes || { items: [], pending: 0 }
      var cross = view.cross || { pending: [], tokens: [] }

      var layerCell = function (key, label, value, sub) {
        return h(
          'div',
          { className: 'fm-cell', key: key },
          h('span', null, label),
          h('b', null, value),
          sub ? h('span', { className: 'fm-muted' }, sub) : null,
        )
      }

      return h(
        'div',
        { className: 'fm-root' },
        h(
          'div',
          { className: 'fm-head' },
          h('span', { className: 'fm-title' }, '鱼的记忆 · 记忆系统'),
          status.pack ? h(Badge, null, status.pack.name) : null,
          h(Badge, null, '只读'),
          h('button', { className: 'fm-btn', onClick: load, disabled: view.loading }, view.loading ? '读取中…' : '刷新'),
        ),

        h(
          'div',
          { className: 'fm-note' },
          '四层各管一段：L1 事实常驻、L2 近期事件、L0 只给线索、L3 逐字原文永不进上下文（要原文就搜）。',
        ),

        h(
          Section,
          { title: '记忆分层', meta: '合计 ' + (stats.totalChars || 0) + ' 字进上下文' },
          h(
            'div',
            { className: 'fm-grid' },
            layerCell('L0', 'L0-INDEX 线索', String(L0.count || 0) + ' 条', (L0.chars || 0) + ' 字'),
            layerCell('L1', 'L1-FACTS 事实', String(L1.count || 0) + ' 条', (L1.chars || 0) + ' 字'),
            layerCell('L2', 'L2-EVENTS 近期', String(L2.count || 0) + ' 条', (L2.days || 0) + ' 天内'),
            layerCell('L3', 'L3-ARCHIVE 逐字', String(L3.lines || 0) + ' 行', bytesText(L3.bytes || 0)),
          ),
          h(
            'div',
            { className: 'fm-muted' },
            '归档目录 ' + (archive.dir || '（未配置，落在包内）') + ' · ' + (L3.files || 0) + ' 个文件 · ' +
              (L3.sessions || 0) + ' 个会话 · 配额占用 ' + ((archive.quotaRatio || 0) * 100).toFixed(3) + '%',
          ),
        ),

        h(
          Section,
          { title: '记忆回溯（L3 逐字）', meta: '压缩/换会话之后靠这个捞原话' },
          h(
            'div',
            { className: 'fm-row', style: { flexDirection: 'row', gap: '8px', alignItems: 'center' } },
            h('input', {
              className: 'fm-input',
              placeholder: '搜逐字：一个词或一句话',
              value: view.query,
              onChange: function (event) {
                patch({ query: event.target.value })
              },
              onKeyDown: function (event) {
                if (event.key === 'Enter') search()
              },
            }),
            h('button', { className: 'fm-btn fm-primary', disabled: view.searching || !String(view.query || '').trim(), onClick: search }, view.searching ? '搜…' : '搜逐字'),
          ),
          view.hits
            ? view.hits.error
              ? h('div', { className: 'fm-note err' }, view.hits.error)
              : view.hits.total === 0
                ? h('div', { className: 'fm-muted' }, '归档里没命中（L3 只存逐字，摘要不进这里）')
                : h(
                    'div',
                    { className: 'fm-list' },
                    view.hits.hits.map(function (hit) {
                      return h(
                        'div',
                        { key: hit.id, className: 'fm-row' },
                        h('div', { className: 'fm-muted' }, String(hit.at || '').slice(0, 16) + ' · ' + hit.role + ' · ' + hit.session),
                        h('div', { className: 'fm-item' }, h('span', { className: 'v' }, hit.text)),
                      )
                    }),
                  )
            : null,
        ),

        h(
          Section,
          { title: '热度话题', meta: (topics.size || 0) + ' 个在榜' },
          (topics.top || []).length === 0
            ? h('div', { className: 'fm-muted' }, '还没有热起来的话题。')
            : h(
                'div',
                { className: 'fm-list' },
                (topics.top || []).map(function (row) {
                  return h(
                    'div',
                    { key: row.topic, className: 'fm-item' },
                    h('span', { className: 'k' }, Math.round(row.score) + ' 分'),
                    h(
                      'span',
                      { className: 'v' },
                      row.topic,
                      h('span', { className: 'fm-muted' }, ' · ' + (row.eventIds || []).length + ' 条关联 · 还有 ' + Math.round((row.ttlMs || 0) / 3600000) + ' 小时'),
                    ),
                  )
                }),
              ),
        ),

        h(
          Section,
          { title: '审计流（AUDIT.log）', meta: (actions.length || 0) + ' 条' },
          actions.length === 0
            ? h('div', { className: 'fm-muted' }, '审计流还是空的。')
            : h(
                'div',
                { className: 'fm-list' },
                actions
                  .slice()
                  .reverse()
                  .map(function (row, index) {
                    return h(
                      Item,
                      { key: 'act-' + index, label: row.agoText || String(row.at || '').slice(11, 19) },
                      (row.action || '?') + (row.tool ? '(' + row.tool + ')' : '') + (row.digest ? ' · ' + row.digest : ''),
                    )
                  }),
              ),
        ),

        h(
          Section,
          { title: '最高指令（AGENTS.md）', meta: agents.configured ? (agents.chars || 0) + ' 字' : '未配置' },
          agents.configured
            ? h(
                'div',
                { className: 'fm-row' },
                h(Item, { label: '文件' }, agents.file),
                h(Item, { label: '状态' }, agents.hasBlock ? '已有插件块' : agents.exists ? '文件在，但还没有插件块' : '文件还没建'),
                h(
                  'div',
                  { className: 'fm-row', style: { flexDirection: 'row', gap: '10px', alignItems: 'center' } },
                  h('button', { className: 'fm-btn fm-primary', disabled: view.rebuildBusy, onClick: rebuild }, view.rebuildBusy ? '重写中…' : '按当前记忆重建'),
                  view.rebuildMsg ? h('span', { className: 'fm-muted' }, view.rebuildMsg) : null,
                ),
              )
            : h('div', { className: 'fm-muted' }, '插件配置里 agentsFile 留空 = 关闭。填一个 AGENTS.md 路径才会写。'),
          h('div', { className: 'fm-muted' }, '只替换标记之间那段，标记外的内容一个字不动；每次写前留 .bak 备份。'),
        ),

        h(
          Section,
          { title: '人格变更申请', meta: changes.pending ? changes.pending + ' 条待批' : '没有待批' },
          (changes.items || []).length === 0
            ? h('div', { className: 'fm-muted' }, '没有申请。认知层想改人格/性格时，会先登记到这里等你点头。')
            : h(
                'div',
                { className: 'fm-list' },
                (changes.items || []).map(function (row) {
                  var stateLabel = row.state === 'pending' ? '待批' : row.state === 'approved' ? '已批准' : '已拒绝'
                  return h(
                    'div',
                    { key: row.id, className: 'fm-item' },
                    h('span', { className: 'k' }, stateLabel),
                    h(
                      'span',
                      { className: 'v' },
                      (row.target || '?') + ' · ' + (row.reason || '没写理由'),
                      h('span', { className: 'fm-muted' }, ' · ' + String(row.created_at || '').slice(0, 16).replace('T', ' ')),
                      row.state === 'pending'
                        ? h(
                            'span',
                            { style: { display: 'inline-flex', gap: '6px', marginLeft: '8px' } },
                            h(
                              'button',
                              { className: 'fm-btn fm-primary', disabled: Boolean(view.decideBusy), onClick: function () { decide(row.id, true) } },
                              '批准',
                            ),
                            h(
                              'button',
                              { className: 'fm-btn', disabled: Boolean(view.decideBusy), onClick: function () { decide(row.id, false) } },
                              '拒绝',
                            ),
                          )
                        : row.state === 'approved'
                          ? h(
                              'span',
                              { style: { display: 'inline-flex', gap: '6px', marginLeft: '8px' } },
                              h(
                                'button',
                                { className: 'fm-btn fm-primary', disabled: Boolean(view.decideBusy), onClick: function () { applyChange(row.id) } },
                                '落地到卡片',
                              ),
                            )
                          : null,
                    ),
                  )
                }),
              ),
          view.changesMsg ? h('div', { className: 'fm-muted' }, view.changesMsg) : null,
          h('div', { className: 'fm-muted' }, '批准只改状态并留审计；真正改人格卡仍然要人来做——这一页不会自动改卡。'),
        ),

        h(
          Section,
          { title: '跨人格读取申请', meta: (cross.pending || []).length ? cross.pending.length + ' 条待确认' : '没有待确认' },
          (cross.pending || []).length === 0
            ? h('div', { className: 'fm-muted' }, '没有申请。想读另一套人格的记忆，得先在这里点头；令牌 10 分钟、一次性。')
            : h(
                'div',
                { className: 'fm-list' },
                (cross.pending || []).map(function (row) {
                  return h(
                    'div',
                    { key: row.id, className: 'fm-item' },
                    h('span', { className: 'k' }, '待确认'),
                    h(
                      'span',
                      { className: 'v' },
                      '→ ' + (row.targetPersonaId || '?'),
                      h('span', { className: 'fm-muted' }, ' · ' + (row.reason || '没写理由')),
                      h(
                        'span',
                        { style: { display: 'inline-flex', gap: '6px', marginLeft: '8px' } },
                        h(
                          'button',
                          { className: 'fm-btn fm-primary', disabled: Boolean(view.decideBusy), onClick: function () { decideCross(row.id, true) } },
                          '给令牌',
                        ),
                        h(
                          'button',
                          { className: 'fm-btn', disabled: Boolean(view.decideBusy), onClick: function () { decideCross(row.id, false) } },
                          '拒绝',
                        ),
                      ),
                    ),
                  )
                }),
              ),
          (cross.tokens || []).length ? h('div', { className: 'fm-muted' }, '现存令牌 ' + cross.tokens.length + ' 张（每张一次性，用完即废）') : null,
          view.crossMsg ? h('div', { className: 'fm-muted' }, view.crossMsg) : null,
        ),

        h(
          'div',
          { className: 'fm-note' },
          '这一页也能只读：没有任何改卡片的入口。唯一的写操作是「按当前记忆重建」AGENTS.md 那一段。',
        ),
      )
    }

    function apply(ctx) {
      ctx.effect(function () {
        var id = 'dsh-fish-memory-styles'
        if (document.getElementById(id) === null) {
          var style = document.createElement('style')
          style.id = id
          style.textContent = CSS
          document.head.appendChild(style)
        }
        return function () {
          var el = document.getElementById(id)
          if (el !== null && el.parentNode !== null) el.parentNode.removeChild(el)
        }
      }, 'dsh-fish-memory: styles')

      ctx.slots.inject('settings.section', function () {
        var first = ctx.slots.register(
          {
            name: 'settings.section',
            id: 'fish-memory',
            order: 49,
            label: function () {
              return '鱼的记忆'
            },
          },
          function () {
            return h(Boundary, null, h(FishMemoryPage, null))
          },
        )
        var second = ctx.slots.register(
          {
            name: 'settings.section',
            id: 'fish-memory-system',
            order: 50,
            label: function () {
              return '鱼的记忆 · 记忆系统'
            },
          },
          function () {
            return h(Boundary, null, h(MemorySystemPage, null))
          },
        )
        return function () {
          if (typeof first === 'function') first()
          if (typeof second === 'function') second()
        }
      })
    }

    module.exports = {
      name: 'fish-memory-page',
      inject: ['slots'],
      apply: apply,
    }
    return module.exports
  },
})
