/**
 * DSH-WHALESONG · 浏览器半侧（手写 __ModuleLoader__ bundle，不需要构建）
 *
 * 一页：设置 → 鲸歌 · 记忆（settings.section, order 49）。
 * 只展示 0.1.0 现在有的东西：
 *   三卡状态（版本 / 版本链 / 校验）
 *   记忆卡四段、人格卡四段、性格卡四段
 *   数据源清单、工具说明
 * 操作只有两个：刷新、建卡 / 重建（POST /whalesong/api/build）。
 *
 * 纪律：
 *   1) 服务端字段一律过 obj()/arr()/num()/str()，缺字段退回占位，不直接点深属性。
 *   2) 页面外包一层错误边界，渲染抛错显示提示，不白屏。
 */
window.__ModuleLoader__.load({
  id: 'dsh-whalesong',
  factory: function (require) {
    var module = { exports: {} }

    var React = require('react')
    var h = React.createElement
    var useState = React.useState
    var useEffect = React.useEffect

    var API_REV = 4

    // 与 Host 侧同一张表：第一格是干净前缀，之后每次重载往后挪一格。
    var API_CANDIDATES = ['/whalesong/api']
    for (var apiIndex = 2; apiIndex <= 64; apiIndex += 1) API_CANDIDATES.push('/whalesong/v' + apiIndex + '/api')

    // =====================================================================
    // 0. 取值防御
    // =====================================================================

    function obj(value) {
      return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
    }

    function arr(value) {
      return Array.isArray(value) ? value : []
    }

    function num(value, fallback) {
      var n = typeof value === 'number' ? value : Number(value)
      if (isFinite(n)) return n
      return typeof fallback === 'number' ? fallback : 0
    }

    function str(value, fallback) {
      var text = typeof value === 'string' ? value : ''
      if (text) return text
      return typeof fallback === 'string' ? fallback : ''
    }

    function short(value, size) {
      var text = str(value)
      if (!text) return '—'
      var max = num(size, 16)
      return text.length > max ? text.slice(0, max) + '…' : text
    }

    // 路径：家目录缩成 ~，太长只留最后两段；完整值放 title，不硬拆单词。
    function shortPath(value) {
      var text = str(value)
      if (!text) return '—'
      var shown = text.replace(/^[A-Za-z]:\\Users\\[^\\]+\\/, '~\\')
      if (shown.length <= 40) return shown
      var parts = shown.split('\\')
      return parts.length > 2 ? '…\\' + parts.slice(-2).join('\\') : short(shown, 40)
    }

    function hashShort(value) {
      var text = str(value)
      if (!text) return '—'
      var body = text.indexOf('sha256:') === 0 ? text.slice(7) : text
      return body.slice(0, 12)
    }

    function when(value) {
      var text = str(value)
      if (!text) return '—'
      return text.slice(0, 16).replace('T', ' ')
    }

    function bytesText(value) {
      var size = num(value, 0)
      if (size < 1024) return size + ' B'
      if (size < 1024 * 1024) return (size / 1024).toFixed(1) + ' KB'
      return (size / 1024 / 1024).toFixed(1) + ' MB'
    }

    function clampText(value, size) {
      var text = str(value).replace(/\s+/g, ' ')
      return text.length > size ? text.slice(0, size) + '…' : text
    }

    // =====================================================================
    // 1. 小组件
    // =====================================================================

    function Badge(props) {
      return h('span', { className: 'fm-badge ' + str(props.tone, 'idle') }, props.children)
    }

    function Card(props) {
      return h(
        'section',
        { className: 'fm-card' + (props.wide ? ' fm-wide' : '') },
        h(
          'header',
          { className: 'fm-card-head' },
          h('h3', { className: 'fm-card-title' }, props.title),
          props.meta ? h('span', { className: 'fm-meta' }, props.meta) : null,
        ),
        props.children,
      )
    }

    function Empty(props) {
      return h('div', { className: 'fm-empty' }, props.children || '还没有数据。')
    }

    function Note(props) {
      return h('p', { className: 'fm-note ' + str(props.tone) }, props.children)
    }

    function ListBlock(props) {
      var rows = arr(props.rows)
      if (rows.length === 0) return h(Empty, null, props.empty || '空')
      return h(
        'ul',
        { className: 'fm-list' },
        rows.map(function (row, index) {
          return h('li', { className: 'fm-li', key: index }, row)
        }),
      )
    }

    function KeyValue(props) {
      return h(
        'div',
        { className: 'fm-kv' },
        h('span', { className: 'fm-k' }, props.k),
        h('span', { className: 'fm-v' }, props.children),
      )
    }

    function Bars(props) {
      var rows = arr(props.rows)
      if (rows.length === 0) return h(Empty, null, '还没有基质。')
      return h(
        'div',
        { className: 'fm-bars' },
        rows.map(function (row) {
          var value = num(row.value, 0)
          return h(
            'div',
            { className: 'fm-bar-row', key: str(row.dim, String(value)) },
            h('span', { className: 'fm-bar-label' }, str(row.label, str(row.dim, '—'))),
            h('span', { className: 'fm-bar-track' }, h('span', { className: 'fm-bar-fill', style: { width: Math.max(0, Math.min(100, value)) + '%' } })),
            h('span', { className: 'fm-bar-value' }, String(value)),
          )
        }),
      )
    }

    // =====================================================================
    // 2. 错误边界
    // =====================================================================

    function Boundary(props) {
      var _this
      function BoundaryClass(p) {
        _this = this
        React.Component.call(this, p)
        this.state = { error: '' }
      }
      BoundaryClass.prototype = Object.create(React.Component.prototype)
      BoundaryClass.prototype.constructor = BoundaryClass
      BoundaryClass.getDerivedStateFromError = function (error) {
        return { error: String(error && error.message ? error.message : error) }
      }
      BoundaryClass.prototype.render = function () {
        if (this.state.error) {
          return h('div', { className: 'fm-page' }, h(Note, { tone: 'err' }, '页面渲染出错：' + this.state.error))
        }
        return props.children
      }
      return h(BoundaryClass, null)
    }

    // =====================================================================
    // 3. 数据抓取
    // =====================================================================

    function fetchJson(url, options) {
      var init = options || {}
      init.headers = init.headers || {}
      init.headers.accept = 'application/json'
      return fetch(url, init).then(function (response) {
        return response.json().then(function (body) {
          if (!response.ok) {
            var reason = body && (body.error || body.reason)
              ? String(body.error || body.reason)
              : 'HTTP ' + response.status
            throw new Error(reason)
          }
          return body
        })
      })
    }

    // =====================================================================
    // 4. 页面
    // =====================================================================

    function Page() {
      var initial = { loading: true, error: '', status: null, cards: null, prompt: null, pending: null, usage: null, subagentRecords: null, notice: '', busy: false, selectedSubagent: {}, subagentExpanded: false, egressId: '', egressAllow: false, egressReason: '', egressResult: null, budgetDraft: null, budgetBusy: false }
      var pair = useState(initial)
      var state = pair[0]
      var setState = pair[1]
      var tailPair = useState({ sessionId: '', loading: false, result: null, error: '' })
      var tail = tailPair[0]
      var setTailState = tailPair[1]

      function patch(next) {
        setState(function (prev) {
          var merged = {}
          for (var key in prev) merged[key] = prev[key]
          for (var key2 in next) merged[key2] = next[key2]
          return merged
        })
      }

      // 按候选前缀找「版本对得上」的那一个：响应里带 api === API_REV 才算数。
      function findApi() {
        var index = 0
        function next() {
          if (index >= API_CANDIDATES.length) return Promise.resolve(null)
          var base = API_CANDIDATES[index]
          index += 1
          return fetchJson(base + '/status').then(
            function (body) {
              if (body && body.api === API_REV && body.schema === 'dsh-whalesong/status@2') return { base: base, status: body }
              return next()
            },
            function () {
              return next()
            },
          )
        }
        return next()
      }

      function load() {
        patch({ loading: true, error: '' })
        findApi()
          .then(function (found) {
            if (!found) throw new Error('接口都对不上（宿主可能还挂着旧路由），刷新页面或重载插件后再试')
            return Promise.all([
              fetchJson(found.base + '/cards').catch(function () { return { cards: null } }),
              fetchJson(found.base + '/prompt').catch(function () { return null }),
              fetchJson(found.base + '/pending').catch(function () { return { ok: true, proposals: [], writes: [], settings: { autoDiscardStale: false, autoApprove: false, source: 'config' } } }),
              fetchJson(found.base + '/usage').catch(function () { return null }),
              fetchJson(found.base + '/subagent/records').catch(function () { return { ok: true, records: [] } }),
            ]).then(function (results) {
              var budgetInfo = obj(found.status && found.status.budgetSettings) || {}
              var budgetCaps = obj(budgetInfo.layerCaps) || {}
              var budgetQuotas = obj(budgetInfo.layerQuotas) || {}
              if (Object.keys(budgetQuotas).length === 0) {
                var planLayers = results[1] && results[1].plan && Array.isArray(results[1].plan.layers) ? results[1].plan.layers : []
                planLayers.forEach(function (layer) {
                  if (layer && layer.id !== 'reserve') budgetQuotas[layer.id] = num(layer.allocatedTokens, 0)
                })
              }
              patch({
                loading: false,
                apiBase: found.base,
                status: found.status,
                cards: results[0] && results[0].cards ? results[0].cards : null,
                prompt: results[1],
                pending: results[2],
                usage: results[3],
                subagentRecords: results[4],
                budgetDraft: {
                  promptBudgetTokens: num(budgetInfo.promptBudgetTokens, 5500),
                  caps: {
                    identity: budgetCaps.identity == null ? '' : String(budgetCaps.identity),
                    relevant: budgetCaps.relevant == null ? '' : String(budgetCaps.relevant),
                    recent: budgetCaps.recent == null ? '' : String(budgetCaps.recent),
                    index: budgetCaps.index == null ? '' : String(budgetCaps.index),
                  },
                  quotas: budgetQuotas,
                },
              })
            })
          })
          .catch(function (error) {
            patch({ loading: false, error: String(error && error.message ? error.message : error) })
          })
      }

      function build(force) {
        if (force && typeof window !== 'undefined' && typeof window.confirm === 'function') {
          if (!window.confirm('重建会追加一个新版本，确定？')) return
        }
        var base = str(state.apiBase, API_CANDIDATES[0])
        patch({ busy: true, notice: '' })
        fetchJson(base + '/build', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ force: Boolean(force) }),
        })
          .then(function (result) {
            patch({
              busy: false,
              notice: result && result.ok === false ? '没建成：' + str(result.reason, '未知原因') : '建卡完成，版本 ' + JSON.stringify(obj(result && result.versions) || {}),
            })
            load()
          })
          .catch(function (error) {
            patch({ busy: false, notice: '建卡失败：' + String(error && error.message ? error.message : error) })
          })
      }

      function adjudicate(queue, id, action) {        var base = str(state.apiBase, API_CANDIDATES[0])
        patch({ busy: true, notice: '' })
        fetchJson(base + '/pending/adjudicate', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ queue: queue, id: id, action: action }),
        })
          .then(function (result) {
            patch({
              busy: false,
              notice: result && result.ok === false
                ? '裁定没通过：' + str(result.reason, '未知原因')
                : action === 'reject' ? '已驳回' : '已批准',
            })
            load()
          })
          .catch(function (error) {
            patch({ busy: false, notice: '裁定失败：' + String(error && error.message ? error.message : error) })
          })
      }

      function toggleAutoDiscardStale() {
        var base = str(state.apiBase, API_CANDIDATES[0])
        var pending = obj(state.pending) || {}
        var settings = obj(pending.settings) || {}
        var next = settings.autoDiscardStale !== true
        patch({ busy: true, notice: '' })
        fetchJson(base + '/pending/settings', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ autoDiscardStale: next }),
        })
          .then(function (result) {
            patch({
              busy: false,
              notice: result && result.ok === false
                ? '设置没保存：' + str(result.reason, '未知原因')
                : next ? '已开启：stale 提案会自动清掉' : '已关闭：stale 提案保留',
            })
            load()
          })
          .catch(function (error) {
            patch({ busy: false, notice: '设置失败：' + String(error && error.message ? error.message : error) })
          })
      }

      function toggleAutoApprove() {
        var base = str(state.apiBase, API_CANDIDATES[0])
        var pending = obj(state.pending) || {}
        var settings = obj(pending.settings) || {}
        var next = settings.autoApprove !== true
        patch({ busy: true, notice: '' })
        fetchJson(base + '/pending/settings', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ autoApprove: next }),
        })
          .then(function (result) {
            patch({
              busy: false,
              notice: result && result.ok === false
                ? '设置没保存：' + str(result.reason, '未知原因')
                : next ? '已开启：只自动确认安全的 create；revise/stale/子代理仍人工' : '已关闭：所有提案都等人裁定',
            })
            load()
          })
          .catch(function (error) {
            patch({ busy: false, notice: '设置失败：' + String(error && error.message ? error.message : error) })
          })
      }

      function retractSubagentRecord(id) {
        if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
          if (!window.confirm('删除这条子代理记录？它会转 retracted，从这里消失，但账本仍可追溯。')) return
        }
        var base = str(state.apiBase, API_CANDIDATES[0])
        patch({ busy: true, notice: '' })
        fetchJson(base + '/retract', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: id, reason: 'user-deleted-subagent-record' }),
        })
          .then(function (result) {
            patch({
              busy: false,
              notice: result && result.ok === false
                ? '删除没通过：' + str(result.reason, '未知原因')
                : '已删除：记录转 retracted，不再出现在子代理列表',
            })
            load()
          })
          .catch(function (error) {
            patch({ busy: false, notice: '删除失败：' + String(error && error.message ? error.message : error) })
          })
      }

      function subagentIds() {
        var result = obj(state.subagentRecords) || {}
        return arr(result.records).map(function (row) { return str(row.id) }).filter(Boolean)
      }

      function toggleSubagent(id) {
        setState(function (prev) {
          var selected = {}
          var current = obj(prev.selectedSubagent) || {}
          for (var key in current) selected[key] = current[key]
          selected[id] = !selected[id]
          var next = {}
          for (var key2 in prev) next[key2] = prev[key2]
          next.selectedSubagent = selected
          return next
        })
      }

      function selectAllSubagent() {
        setState(function (prev) {
          var ids = subagentIds()
          var current = obj(prev.selectedSubagent) || {}
          var all = ids.length > 0 && ids.every(function (id) { return current[id] === true })
          var selected = {}
          if (!all) for (var i = 0; i < ids.length; i += 1) selected[ids[i]] = true
          var next = {}
          for (var key in prev) next[key] = prev[key]
          next.selectedSubagent = selected
          return next
        })
      }

      function deleteSelectedSubagent() {
        var ids = subagentIds().filter(function (id) {
          return (obj(state.selectedSubagent) || {})[id] === true
        })
        if (ids.length === 0) return
        if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
          if (!window.confirm('删除选中的 ' + ids.length + ' 条子代理记录？它们会转 retracted，账本留痕。')) return
        }
        var base = str(state.apiBase, API_CANDIDATES[0])
        patch({ busy: true, notice: '' })
        Promise.all(ids.map(function (id) {
          return fetchJson(base + '/retract', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: id, reason: 'user-batch-deleted-subagent-record' }),
          }).then(function (result) { return result && result.ok !== false }, function () { return false })
        })).then(function (results) {
          var failed = results.filter(function (ok) { return !ok }).length
          setState(function (prev) {
            var next = {}
            for (var key in prev) next[key] = prev[key]
            next.busy = false
            next.selectedSubagent = {}
            next.notice = failed
              ? '批量删除完成，' + failed + ' 条失败'
              : '已删除 ' + results.length + ' 条（retracted）'
            return next
          })
          load()
        })
      }

      function saveEgress() {
        var id = String(state.egressId ?? '').trim()
        if (!id) {
          patch({ notice: '先填记录 id' })
          return
        }
        var base = str(state.apiBase, API_CANDIDATES[0])
        patch({ busy: true, notice: '', egressResult: null })
        fetchJson(base + '/records/' + encodeURIComponent(id) + '/egress', {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ allow: state.egressAllow === true, reason: String(state.egressReason ?? '').trim() || (state.egressAllow ? 'owner_authorized' : 'owner_revoked') }),
        })
          .then(function (result) {
            patch({
              busy: false,
              egressResult: result,
              notice: result && result.ok === false
                ? '授权没保存：' + str(result.reason, '未知原因')
                : '已保存：' + id + ' → ' + (state.egressAllow ? '允许出境' : '拒绝出境'),
            })
            load()
          })
          .catch(function (error) {
            patch({ busy: false, notice: '授权失败：' + String(error && error.message ? error.message : error) })
          })
      }

      function promote(id) {
        if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
          if (!window.confirm('晋升核心后它会进核心提示层，确定？')) return
        }
        var base = str(state.apiBase, API_CANDIDATES[0])
        patch({ busy: true, notice: '' })
        fetchJson(base + '/promote', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: id, confirmation: true }),
        })
          .then(function (result) {
            patch({
              busy: false,
              notice: result && result.ok === false ? '晋升没通过：' + str(result.reason, '未知原因') : '已晋升核心',
            })
            load()
          })
          .catch(function (error) {
            patch({ busy: false, notice: '晋升失败：' + String(error && error.message ? error.message : error) })
          })
      }

      function updateTail(patchValue) {
        setTailState(function (prev) {
          var merged = {}
          for (var key in prev) merged[key] = prev[key]
          for (var key2 in patchValue) merged[key2] = patchValue[key2]
          return merged
        })
      }

      function queryTail() {
        var base = str(state.apiBase, API_CANDIDATES[0])
        var sessionId = tail.sessionId
        updateTail({ loading: true, error: '' })
        var query = sessionId ? '?sessionId=' + encodeURIComponent(sessionId) : ''
        fetchJson(base + '/transcript/tail' + query)
          .then(function (result) {
            updateTail({
              loading: false,
              result: result,
              error: result && result.ok === false ? str(result.reason, '未知原因') : '',
            })
          })
          .catch(function (error) {
            updateTail({ loading: false, result: null, error: String(error && error.message ? error.message : error) })
          })
      }

      useEffect(function () {
        load()
      }, [])

      var status = obj(state.status)
      var cards = obj(state.cards)
      var initialized = Boolean(status && status.initialized)
      var verified = Boolean(status && status.verified)

      // 顶部
      var header = h(
        'div',
        { className: 'fm-head' },
        h(
          'div',
          { className: 'fm-title-wrap' },
          h('h2', { className: 'fm-title' }, '鲸歌 · 记忆'),
          h('span', { className: 'fm-sub' }, 'DSH-WHALESONG · 读 dsh-fish → 三卡 → 只读'),
        ),
        h(
          'div',
          { className: 'fm-actions' },
          h(Badge, { tone: initialized ? (verified ? 'ok' : 'err') : 'idle' }, initialized ? (verified ? '只读' : '校验失败') : '未建卡'),
          h('button', { className: 'fm-btn', type: 'button', onClick: load, disabled: state.loading }, state.loading ? '读取中…' : '刷新'),
          initialized
            ? h('button', { className: 'fm-btn fm-btn-warn', type: 'button', onClick: function () { build(true) }, disabled: state.busy }, state.busy ? '重建中…' : '重建')
            : h('button', { className: 'fm-btn fm-btn-main', type: 'button', onClick: function () { build(false) }, disabled: state.busy || state.loading }, state.busy ? '建卡中…' : '建卡'),
        ),
      )

      if (state.error) {
        return h('div', { className: 'fm-page' }, header, h(Note, { tone: 'err' }, '接口读不到：' + state.error + '（Host 侧没注册 /whalesong/api？）'))
      }
      if (!status) {
        return h('div', { className: 'fm-page' }, header, h(Note, null, '正在读…'))
      }

      var fish = obj(status.fish) || {}
      var files = arr(fish.files)
      var sections = obj(status.sections) || {}
      var memorySections = obj(sections.memory) || {}
      var personaSections = obj(sections.persona) || {}
      var characterSections = obj(sections.character) || {}
      var personaCard = obj(cards && cards.persona) || {}
      var personaPayload = obj(personaCard.payload) || {}
      var characterCard = obj(cards && cards.character) || {}
      var characterPayload = obj(characterCard.payload) || {}
      var memoryCard = obj(cards && cards.memory) || {}
      var memoryPayload = obj(memoryCard.payload) || {}
      var identity = obj(personaPayload.identity) || {}
      var pending = obj(state.pending) || {}
      var pendingWrites = arr(pending.writes)
      var pendingProposals = arr(pending.proposals)
      var pendingCount = pendingWrites.length + pendingProposals.length
      var usage = obj(state.usage) || {}
      var subagentRows = arr((obj(state.subagentRecords) || {}).records)
      var selectedSubagent = obj(state.selectedSubagent) || {}
      var selectedSubagentIds = subagentRows.map(function (row) { return str(row.id) }).filter(function (id) { return selectedSubagent[id] === true })
      var allSubagentSelected = subagentRows.length > 0 && selectedSubagentIds.length === subagentRows.length
      var shownSubagentRows = state.subagentExpanded ? subagentRows : subagentRows.slice(0, 3)
      var stackedCount = subagentRows.length - shownSubagentRows.length
      var transcriptState = obj(status.transcript) || {}
      var transcriptEnabled = transcriptState.enabled === true
      var writeStats = obj(status.write) || {}
      var rejectedWrites = num(writeStats.rejected, 0)
      var cardVerify = obj(status.verify) || {}

      // 总览
      var overview = h(
        Card,
        { title: '总览', meta: status.builtAt ? '建卡于 ' + when(status.builtAt) : '还没建卡', wide: true },
        h(
          'div',
          { className: 'fm-grid2' },
          h(
            'div',
            null,
            h(KeyValue, { k: '状态目录' }, h('code', { title: str(status.stateDir) }, shortPath(status.stateDir))),
            h(KeyValue, { k: '数据源' }, h('code', { title: str(fish.root) }, shortPath(fish.root))),
            h(KeyValue, { k: '已建卡' }, initialized ? '是' : '否'),
            h(KeyValue, { k: '版本链' }, verified ? '版本链结构通过' : '未通过'),
            h(KeyValue, { k: '矩阵' }, arr(status.substrate).length + ' 维'),
            h(KeyValue, { k: 'tokens 台账' }, num(usage.entries, 0) + ' 次 · ' + num(usage.usedTokens, 0) + ' tok'),
            h(KeyValue, { k: '失败' }, rejectedWrites > 0 ? rejectedWrites + ' 次拒写' : '无'),
          ),
          h(
            'div',
            null,
            h('div', { className: 'fm-sub-title' }, '三张卡'),
            arr(['memory', 'persona', 'character']).length === 0
              ? null
              : h(
                  'div',
                  { className: 'fm-cards' },
                  ['memory', 'persona', 'character'].map(function (kind) {
                    var info = obj(status.cards && status.cards[kind])
                    var verifyInfo = obj(cardVerify[kind]) || {}
                    var label = kind === 'memory' ? '记忆卡' : kind === 'persona' ? '人格卡' : '性格卡'
                    return h(
                      'div',
                      { className: 'fm-chip-card', key: kind },
                      h('div', { className: 'fm-chip-name' }, label),
                      h('div', { className: 'fm-chip-meta' }, info ? 'v' + num(info.version, 0) + ' · ' + num(info.versionCount, 0) + ' 版' : '未建'),
                      h('div', { className: 'fm-chip-hash' }, info
                        ? (info.hash ? hashShort(info.hash) : (verifyInfo.ok === true ? '链校验通过' : '链未校验'))
                        : '—'),
                    )
                  }),
                ),
          ),
        ),
      )

      // 数据源
      var sourceCard = h(
        Card,
        { title: '数据源', meta: fish.exists ? '只读' : '目录不存在' },
        h(KeyValue, { k: '根目录' }, h('code', { title: str(fish.root) }, shortPath(fish.root) || '未配置 fishDir')),
        h(
          'div',
          { className: 'fm-files' },
          files.map(function (row) {
            return h(
              'div',
              { className: 'fm-file', key: str(row.name, String(Math.random())) },
              h('span', { className: 'fm-file-name' }, str(row.name, '—')),
              h('span', { className: 'fm-file-path' }, short(row.file, 48)),
              h('span', { className: 'fm-file-bytes' }, bytesText(row.bytes)),
              h(Badge, { tone: row.exists ? 'ok' : 'idle' }, row.exists ? '在' : '缺'),
            )
          }),
        ),
        h(KeyValue, { k: '日记 / 作品' }, str(fish.diary, '0') + ' 篇 / ' + str(fish.works, '0') + ' 份'),
      )

      // 记忆卡
      var longTerm = arr(memoryPayload.longTerm)
      var events = arr(memoryPayload.events)
      var tiers = arr(obj(memoryPayload.decay) && memoryPayload.decay.tiers)
      var decay = obj(memoryPayload.decay) || {}
      var memoryCardView = h(
        Card,
        { title: '记忆卡', meta: 'v' + num(obj(memoryCard).version, 0) + ' · 长期记忆 ' + num(memorySections.longTerm, longTerm.length) + ' / 事件 ' + num(memorySections.events, events.length) },
        h('div', { className: 'fm-sub-title' }, '长期记忆'),
        h(
          ListBlock,
          { rows: longTerm.slice(0, 12).map(function (row, index) {
              var tags = [str(row.field, '—')]
              if (row.pinned) tags.push('钉住')
              if (row.clarity) tags.push(num(row.clarity, 0) + '%')
              return h(
                'div',
                { className: 'fm-mem', key: str(row.id, String(index)) },
                h('span', { className: 'fm-tag' }, tags.join(' · ')),
                h('span', { className: 'fm-mem-text' }, clampText(row.text, 160)),
              )
            }), empty: '长期记忆是空的' },
        ),
        h('div', { className: 'fm-sub-title' }, '遗忘曲线'),
        h(
          'div',
          { className: 'fm-tiers' },
          tiers.length === 0
            ? h(Empty, null, '没有遗忘曲线')
            : tiers.map(function (row, index) {
                var maxAge = row && row.maxAgeDays !== null && row.maxAgeDays !== undefined ? num(row.maxAgeDays, 0) + ' 天' : '更久'
                return h('span', { className: 'fm-tier', key: index }, maxAge + ' → ' + str(row && row.stage, '—') + ' ' + num(row && row.clarity, 0) + '%')
              }),
        ),
        h('div', { className: 'fm-sub-title' }, '记忆事件'),
        h(
          ListBlock,
          {
            rows: events.slice(-6).reverse().map(function (row, index) {
              return h(
                'div',
                { className: 'fm-event', key: str(row.id, String(index)) },
                h('span', { className: 'fm-tag' }, when(row.at)),
                h('span', { className: 'fm-mem-text' }, clampText(row.text, 120)),
              )
            }),
            empty: '记忆事件是空的',
          },
        ),
        h('div', { className: 'fm-sub-title' }, '人格基质'),
        h(Bars, { rows: status.substrate }),
      )

      // 人格卡
      var personaCardView = h(
        Card,
        { title: '人格卡', meta: 'v' + num(obj(personaCard).version, 0) + ' · 价值 ' + num(personaSections.values, arr(personaPayload.values).length) + ' / 认知 ' + num(personaSections.cognition, arr(personaPayload.cognition).length) + ' / 行为 ' + num(personaSections.behavior, arr(personaPayload.behavior).length) },
        h(
          'div',
          { className: 'fm-identity' },
          h(KeyValue, { k: '名字' }, str(identity.name, '—')),
          h(KeyValue, { k: '年龄' }, str(identity.age, '—')),
          h(KeyValue, { k: '身份' }, str(identity.role, '—')),
          h(KeyValue, { k: '摘要' }, str(identity.summary, '—')),
        ),
        h('div', { className: 'fm-sub-title' }, '身份锚点'),
        h(
          ListBlock,
          { rows: arr(identity.anchors).slice(0, 4).map(function (text, index) {
              return h('span', { className: 'fm-anchor', key: index }, clampText(text, 140))
            }), empty: '没有锚点' },
        ),
        h('div', { className: 'fm-sub-title' }, '价值体系'),
        h(ListBlock, { rows: arr(personaPayload.values).map(function (row, index) {
            return h('span', { key: index }, clampText(row.text, 140))
          }), empty: '价值体系是空的' }),
        h('div', { className: 'fm-sub-title' }, '认知模式'),
        h(ListBlock, { rows: arr(personaPayload.cognition).map(function (row, index) {
            return h('span', { key: index }, clampText(row.text, 140))
          }), empty: '认知模式是空的' }),
        h('div', { className: 'fm-sub-title' }, '行为模式'),
        h(ListBlock, { rows: arr(personaPayload.behavior).map(function (row, index) {
            return h('span', { key: index }, clampText(row.text, 140))
          }), empty: '行为模式是空的' }),
      )

      // 性格卡
      var speech = obj(characterPayload.speech) || {}
      var characterCardView = h(
        Card,
        { title: '性格卡', meta: 'v' + num(obj(characterCard).version, 0) + ' · 特质 ' + num(characterSections.traits, arr(characterPayload.traits).length) + ' / 情绪 ' + num(characterSections.emotions, arr(characterPayload.emotions).length) + ' / 决策 ' + num(characterSections.decisions, arr(characterPayload.decisions).length) },
        h('div', { className: 'fm-sub-title' }, '性格特征'),
        h(
          'div',
          { className: 'fm-traits' },
          arr(characterPayload.traits).map(function (row, index) {
            return h(
              'span',
              { className: 'fm-trait', key: str(row.key, String(index)) },
              str(row.key, '—'),
              h('em', null, ' ' + num(row.strength, 0)),
            )
          }),
        ),
        h('div', { className: 'fm-sub-title' }, '情绪倾向'),
        h(
          ListBlock,
          { rows: arr(characterPayload.emotions).map(function (row, index) {
              return h(
                'span',
                { className: 'fm-emotion', key: str(row.key, String(index)) },
                h('strong', null, str(row.trigger, '—')),
                ' → ',
                str(row.response, '—'),
              )
            }), empty: '情绪倾向是空的' },
        ),
        h('div', { className: 'fm-sub-title' }, '交流习惯'),
        h(
          'div',
          { className: 'fm-speech' },
          h(KeyValue, { k: '一句' }, '约 ' + num(speech.sentenceLength, 20) + ' 字'),
          h(KeyValue, { k: '标点' }, str(speech.punctuation, '—')),
          h(KeyValue, { k: '口癖' }, arr(speech.catchphrases).length ? '「' + arr(speech.catchphrases).join('」「') + '」' : '—'),
          h(KeyValue, { k: '分段上限' }, String(num(speech.maxParts, 4))),
        ),
        h(ListBlock, { rows: arr(speech.rules).map(function (text, index) {
            return h('span', { key: index }, clampText(text, 140))
          }), empty: '没有额外说话规则' }),
        h('div', { className: 'fm-sub-title' }, '决策倾向'),
        h(ListBlock, { rows: arr(characterPayload.decisions).map(function (row, index) {
            return h(
              'span',
              { key: str(row.key, String(index)) },
              h('span', { className: 'fm-tag' }, str(row.kind, '—')),
              ' ',
              clampText(row.rule, 140),
            )
          }), empty: '决策倾向是空的' }),
      )

      // 工具
      var toolsCard = h(
        Card,
        { title: '工具与边界', meta: '4 个', wide: true },
        h(
          'div',
          { className: 'fm-tools' },
          [
            ['fish_build', '写', '读 dsh-fish → 解析 → 三卡 → 只读；重建要 force'],
            ['fish_status', '读', '版本 / 版本链 / 校验 / 四段计数 / 基质 / 数据源'],
            ['fish_verify', '读', '复算三条卡片链'],
            ['fish_recall', '读', '长期记忆与记忆事件的字面检索'],
          ].map(function (row, index) {
            return h(
              'div',
              { className: 'fm-tool', key: index },
              h('code', null, row[0]),
              h('span', { className: 'fm-tool-perm' }, row[1]),
              h('span', { className: 'fm-tool-desc' }, row[2]),
            )
          }),
        ),
        h(Note, null, '对 dsh-fish 只读；手改 head 或版本链结构 → 校验失败；页面不提供编辑卡片的入口。'),
      )

      // 提示段预览（页面底部）
      var promptInfo = obj(state.prompt)
      var promptText = str(promptInfo && promptInfo.text)
      var promptPlan = obj(promptInfo && promptInfo.plan)

      var planLayerNames = { identity: '身份/价值', relevant: '相关', recent: '近期', index: '索引', reserve: '预留' }
      var planStatusNames = { ready: '就绪', warning: '估算', failed: '失败' }
      var estimatorNames = { tokenizer_exact: '精确 tokenizer', host_estimate: '宿主估算', fallback_estimated: '字节回退', server_usage: '服务端 usage' }

      function planPreview() {
        if (!promptPlan || !promptPlan.planId) return null
        var planBudget = obj(promptPlan.budget)
        var planEstimator = obj(promptPlan.estimator)
        var layers = Array.isArray(promptPlan.layers) ? promptPlan.layers : []
        var dropped = layers.reduce(function (sum, layer) { return sum + num(layer.droppedCount, 0) }, 0)
        return h(
          'div',
          { className: 'fm-plan' },
          h(
            'div',
            { className: 'fm-plan-head' },
            '计划 ' + str(promptPlan.planId).slice(0, 15) + '… · ' + str(planStatusNames[str(promptPlan.status)] || promptPlan.status) + ' · ' +
              num(planBudget.effectiveTokens, 0) + ' token · ' + str(estimatorNames[str(planEstimator.kind)] || planEstimator.kind) +
              (dropped > 0 ? ' · 排除 ' + dropped + ' 条' : ''),
          ),
          h(
            'div',
            { className: 'fm-plan-layers' },
            layers.map(function (layer) {
              var allocated = Math.max(1, num(layer.allocatedTokens, 1))
              var used = num(layer.usedTokens, 0)
              var percent = Math.max(0, Math.min(100, Math.round((used / allocated) * 100)))
              var emptyHint = str(layer.id) === 'relevant' && used === 0 && num(layer.droppedCount, 0) === 0 ? ' · 需任务文本' : ''
              return h(
                'div',
                { className: 'fm-plan-row', key: str(layer.id) },
                h('span', { className: 'fm-plan-name' }, str(planLayerNames[str(layer.id)] || layer.id)),
                h('span', { className: 'fm-plan-bar' }, h('span', { className: 'fm-plan-fill', style: { width: percent + '%' } })),
                h('span', { className: 'fm-plan-num' }, used + '/' + allocated + (num(layer.droppedCount, 0) > 0 ? ' · 丢' + num(layer.droppedCount, 0) : '') + emptyHint),
              )
            }),
          ),
        )
      }

      function promptEmptyText() {
        var reason = promptInfo ? str(promptInfo.emptyReason) : ''
        if (reason === 'not-built') return '还没建卡——先点右上角「建卡」。'
        if (reason === 'chain-broken') return '版本链断了，提示段已关闭；先 fish_verify 看断在哪一版。'
        return '这一轮没有注入内容（接口没回，或引擎没给）。'
      }

      function copyPrompt() {
        try {
          if (typeof navigator === 'undefined' || !navigator.clipboard || !navigator.clipboard.writeText) {
            patch({ notice: '浏览器不让复制，手动选吧' })
            return
          }
          navigator.clipboard.writeText(promptText).then(
            function () {
              patch({ notice: '提示段已复制（' + promptText.length + ' 字）' })
            },
            function () {
              patch({ notice: '复制失败，手动选吧' })
            },
          )
        } catch (error) {
          patch({ notice: '复制失败，手动选吧' })
        }
      }

      function saveBudget() {
        var draft = obj(state.budgetDraft)
        if (!draft) return
        var base = str(state.apiBase, API_CANDIDATES[0])
        var caps = {}
        ;['identity', 'relevant', 'recent', 'index'].forEach(function (id) {
          var raw = draft.caps ? draft.caps[id] : ''
          if (raw === '' || raw == null) return
          var value = Number(raw)
          if (Number.isFinite(value) && value >= 0) caps[id] = Math.floor(value)
        })
        patch({ budgetBusy: true, error: '' })
        fetchJson(base + '/budget/settings', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            promptBudgetTokens: Number(draft.promptBudgetTokens),
            layerCaps: caps,
          }),
        }).then(
          function () {
            patch({ budgetBusy: false, notice: '预算已保存，下一轮生效' })
            load()
          },
          function (error) {
            patch({ budgetBusy: false, error: String(error && error.message ? error.message : error) })
          },
        )
      }

      function budgetEditor() {
        var draft = obj(state.budgetDraft)
        if (!draft) return null
        var rows = [['identity', '身份/价值'], ['relevant', '相关'], ['recent', '近期'], ['index', '索引']]
        return h(
          'div',
          { className: 'fm-budget' },
          h('div', { className: 'fm-budget-title' }, '预算上限（0 = 关闭该层；留空 = 用默认配额；只削不借）'),
          h(
            'div',
            { className: 'fm-budget-row' },
            h('label', null, '总预算'),
            h('input', {
              className: 'fm-input fm-budget-total',
              type: 'number',
              min: 1000,
              max: 40000,
              step: 100,
              value: draft.promptBudgetTokens,
              onChange: function (event) {
                patch({ budgetDraft: Object.assign({}, draft, { promptBudgetTokens: event && event.target ? event.target.value : '' }) })
              },
            }),
            h('span', { className: 'fm-budget-hint' }, 'token（1000–40000）'),
          ),
          rows.map(function (row) {
            var id = row[0]
            var quota = num(draft.quotas && draft.quotas[id], 0)
            return h(
              'div',
              { className: 'fm-budget-row', key: id },
              h('label', null, row[1]),
              h('input', {
                className: 'fm-input fm-budget-cap',
                type: 'number',
                min: 0,
                max: quota,
                placeholder: String(quota),
                value: draft.caps ? draft.caps[id] : '',
                onChange: function (event) {
                  var caps = Object.assign({}, draft.caps || {})
                  var raw = event && event.target ? event.target.value : ''
                  caps[id] = raw === '' ? '' : raw
                  patch({ budgetDraft: Object.assign({}, draft, { caps: caps }) })
                },
              }),
              h('span', { className: 'fm-budget-hint' }, '默认 ' + quota),
            )
          }),
          h(
            'button',
            { className: 'fm-btn', type: 'button', disabled: state.budgetBusy, onClick: saveBudget },
            state.budgetBusy ? '保存中…' : '保存预算（下一轮生效）',
          ),
        )
      }

      var promptCard = h(
        Card,
        {
          title: '提示段预览',
          meta: promptText ? promptInfo.length + ' 字 / 预算 ' + num(promptInfo.budget, 6000) + ' / ' + num(promptInfo.lines, 0) + ' 行' : '空',
          wide: true,
        },
        h(Note, null, '这是下一轮真正注入 systemPrompt.section 的原文；本轮已经发出去的回溯不了，重建后才变。'),
        planPreview(),
        budgetEditor(),
        promptText
          ? h(
              'div',
              { className: 'fm-prompt-wrap' },
              h('pre', { className: 'fm-prompt' }, promptText),
              h('div', { className: 'fm-prompt-foot' }, h('button', { className: 'fm-btn', type: 'button', onClick: copyPrompt }, '复制提示段')),
            )
          : h(Note, { tone: 'err' }, promptEmptyText()),
      )

      var tailMessages = tail.result && tail.result.ok ? arr(tail.result.messages) : []
      var transcriptCard = h(
        Card,
        { title: '原文回查', meta: transcriptEnabled ? '本机只读 · 双帽截断' : '默认关闭', wide: true },
        h(Note, null, '按 sessionId 取原文；留空则按服务侧 timeline 把同 timeline 的会话聚合。默认过滤注入回声（echoed）；原文不进三卡、不出境。'),
        h(
          'div',
          { className: 'fm-tail-row' },
          h('input', {
            className: 'fm-input',
            type: 'text',
            placeholder: 'sessionId（可留空，走 timeline 聚合）',
            value: tail.sessionId,
            onChange: function (event) {
              updateTail({ sessionId: String(event && event.target ? event.target.value : '') })
            },
          }),
          h('button', {
            className: 'fm-btn',
            type: 'button',
            disabled: tail.loading || !transcriptEnabled,
            onClick: queryTail,
          }, tail.loading ? '读取中…' : '查最近'),
        ),
        transcriptEnabled ? null : h(Note, null, '要开原文回查，先在 profile 里把 transcript.enabled 打开并跑一次 memory_transcript_ingest。'),
        tail.error ? h(Note, { tone: 'err' }, '读不到：' + tail.error) : null,
        tailMessages.length > 0
          ? h(
              'div',
              { className: 'fm-tail-list' },
              tailMessages.map(function (row, index) {
                return h(
                  'div',
                  { className: 'fm-tail-item', key: str(row.txId, String(index)) },
                  h('span', { className: 'fm-tag' }, [str(row.role, '?'), str(row.speaker, '—'), when(row.at)].join(' · ')),
                  h('div', { className: 'fm-mem-text' }, clampText(row.text, 400)),
                )
              }),
            )
          : null,
        tail.result && tail.result.ok && tail.result.truncated ? h(Note, null, '截断了：' + str(tail.result.reason, 'transcript_tail_limited')) : null,
      )

      // 注意力条：只说「要不要你动」；健康细节折叠到 advanced 里。
      var attentionTone = 'ok'
      var attentionText = ''
      if (!initialized) {
        attentionTone = 'warn'
        attentionText = '还没建卡——把 fishDir 指到 dsh-fish 的状态目录，点右上角「建卡」。'
      } else if (!verified) {
        attentionTone = 'err'
        attentionText = '校验失败——三张卡不再注入，先跑 fish_verify 看哪张卡或哪个文件被改过。'
      } else if (promptInfo && promptInfo.initialized && !promptText) {
        attentionTone = 'warn'
        attentionText = '提示段现在是空的——' + promptEmptyText()
      } else if (pendingCount > 0) {
        attentionTone = 'warn'
        attentionText = '有 ' + pendingCount + ' 条候选等你裁定——'
          + (pendingWrites.length ? pendingWrites.length + ' 条子代理写入' : '')
          + (pendingWrites.length && pendingProposals.length ? '、' : '')
          + (pendingProposals.length ? pendingProposals.length + ' 条摄入提案' : '')
          + '。'
      } else if (promptText) {
        attentionText = '运行正常：三卡就绪，下一轮提示段 ' + num(promptInfo.length, 0) + ' 字 / 预算 ' + num(promptInfo.budget, 6000) + '。'
      } else {
        attentionText = '三卡就绪；提示段预览还没读回来，点「刷新」。'
      }

      var attention = h(
        'div',
        { className: 'fm-attention ' + attentionTone },
        h('span', { className: 'fm-attention-dot' }),
        h('span', { className: 'fm-attention-text' }, attentionText),
      )

      var pendingSettings = obj(pending.settings) || {}
      var autoDiscardStale = pendingSettings.autoDiscardStale === true
      var autoApprove = pendingSettings.autoApprove === true
      var pendingCard = h(
        Card,
        { title: '待裁定', meta: '子代理写入 ' + pendingWrites.length + ' · 摄入提案 ' + pendingProposals.length, wide: true },
        h(Note, null, '批准子代理写入只进 subagent 分区，永不进身份/核心；readFrom 命中注入台账会被 lineage_echo 拒；驳回会落 retracted。'),
        h('label', { className: 'fm-pending-setting' },
          h('input', {
            type: 'checkbox',
            checked: autoDiscardStale,
            disabled: state.busy,
            onChange: function () { toggleAutoDiscardStale() },
          }),
          h('span', null, '自动清掉 stale 提案'),
          h('span', { className: 'fm-pending-hint' }, autoDiscardStale ? '开 · 旧记录不会自动标 stale' : '关 · stale 保留待裁定'),
        ),
        h('label', { className: 'fm-pending-setting' },
          h('input', {
            type: 'checkbox',
            checked: autoApprove,
            disabled: state.busy,
            onChange: function () { toggleAutoApprove() },
          }),
          h('span', null, '自动确认安全 create'),
          h('span', { className: 'fm-pending-hint' }, autoApprove ? '开 · 只过普通新建；revise/stale/子代理仍人工' : '关 · 所有提案都等人裁定'),
        ),
        pendingCount === 0 ? h(Note, null, '现在没有待裁定。') : null,
        h(
          'div',
          { className: 'fm-pending' },
          pendingWrites.map(function (row, index) {
            var origin = obj(row.origin) || {}
            var lineage = obj(row.lineage) || {}
            var isMerge = row.queue === 'merge'
            var meta = isMerge
              ? ['合并证据', str(origin.targetId, '—')]
              : [str(origin.pluginId, 'subagent'), str(row.trustTier, 'model_generated')]
            if (lineage.hit) meta.push('血缘命中')
            return h(
              'div',
              { className: 'fm-pending-row', key: str(row.id, String(index)) },
              h('div', { className: 'fm-pending-head' },
                h('span', { className: 'fm-tag' }, meta.join(' · ')),
                h('span', { className: 'fm-pending-id' }, str(row.id)),
              ),
              h('div', { className: 'fm-mem-text' }, clampText(row.text, 160)),
              h('div', { className: 'fm-pending-actions' },
                h('button', {
                  className: 'fm-btn fm-btn-main',
                  type: 'button',
                  disabled: state.busy,
                  onClick: function () { adjudicate('write', row.id, 'approve') },
                }, isMerge ? '批准合并' : '批准进子代理'),
                h('button', {
                  className: 'fm-btn fm-btn-warn',
                  type: 'button',
                  disabled: state.busy,
                  onClick: function () { adjudicate('write', row.id, 'reject') },
                }, '驳回'),
              ),
            )
          }),
          pendingProposals.map(function (row, index) {
            var record = obj(row.record) || {}
            var isStale = row.op === 'propose_stale'
            var text = isStale
              ? '旧记录已从源消失：' + str(row.id, '—')
              : str(record.text, str(row.text, '（空提案，待清理）'))
            return h(
              'div',
              { className: 'fm-pending-row', key: str(row.proposalId, String(index)) },
              h('div', { className: 'fm-pending-head' },
                h('span', { className: 'fm-tag' }, str(row.state, 'proposal') + ' · ' + str(row.op, '—')),
                h('span', { className: 'fm-pending-id' }, str(row.proposalId)),
              ),
              h('div', { className: 'fm-mem-text' }, clampText(text, 160)),
              h('div', { className: 'fm-pending-actions' },
                h('button', {
                  className: 'fm-btn fm-btn-main',
                  type: 'button',
                  disabled: state.busy,
                  onClick: function () { adjudicate('ingest', row.proposalId, 'confirm') },
                }, isStale ? '确认标 stale' : '确认入账'),
                h('button', {
                  className: 'fm-btn fm-btn-warn',
                  type: 'button',
                  disabled: state.busy,
                  onClick: function () { adjudicate('ingest', row.proposalId, 'reject') },
                }, isStale ? '不标 stale' : '丢弃'),
              ),
            )
          }),
        ),
      )

      var subagentCard = subagentRows.length === 0 ? null : h(
        Card,
        { title: '子代理记录', meta: subagentRows.length + ' 条 · 批准后的 active' + (stackedCount > 0 ? ' · 堆叠 ' + stackedCount : ''), wide: true },
        h(Note, null, '这些记录只在子代理档可见。晋升核心需要证据回指核验通过；identity 永远不能晋升。'),
        h('div', { className: 'fm-subagent-tools' },
          h('label', { className: 'fm-check' },
            h('input', { type: 'checkbox', checked: allSubagentSelected, disabled: state.busy, onChange: selectAllSubagent }),
            '全选',
          ),
          h('button', {
            className: 'fm-btn fm-btn-warn',
            type: 'button',
            disabled: state.busy || selectedSubagentIds.length === 0,
            onClick: deleteSelectedSubagent,
          }, '删除选中（' + selectedSubagentIds.length + '）'),
          subagentRows.length > 3 ? h('button', {
            className: 'fm-btn',
            type: 'button',
            disabled: state.busy,
            onClick: function () { patch({ subagentExpanded: !state.subagentExpanded }) },
          }, state.subagentExpanded ? '收起' : '展开全部（' + subagentRows.length + '）') : null,
        ),
        stackedCount > 0 ? h('div', { className: 'fm-stack-note' }, '已堆叠 ' + stackedCount + ' 条；展开后可多选批量删除。') : null,
        h(
          'div',
          { className: 'fm-pending' },
          shownSubagentRows.map(function (row, index) {
            var verified = num(row.verifiedEvidence, 0)
            var picked = selectedSubagent[str(row.id)] === true
            return h(
              'div',
              { className: 'fm-pending-row' + (picked ? ' fm-selected' : ''), key: str(row.id, String(index)) },
              h('div', { className: 'fm-pending-head' },
                h('label', { className: 'fm-check' },
                  h('input', { type: 'checkbox', checked: picked, disabled: state.busy, onChange: function () { toggleSubagent(row.id) } }),
                ),
                h('span', { className: 'fm-tag' }, [str(row.trustTier, 'unknown'), '核验证据 ' + verified, when(row.verifiedAt)].join(' · ')),
                h('span', { className: 'fm-pending-id' }, str(row.id)),
              ),
              h('div', { className: 'fm-mem-text' }, clampText(row.text, 160)),
              h('div', { className: 'fm-pending-actions' },
                h('button', {
                  className: 'fm-btn fm-btn-main',
                  type: 'button',
                  disabled: state.busy || verified < 1,
                  title: verified < 1 ? '需要至少一条核验证据，当前为 0' : '晋升到核心提示层',
                  onClick: function () { promote(row.id) },
                }, '晋升核心'),
                h('button', {
                  className: 'fm-btn fm-btn-warn',
                  type: 'button',
                  disabled: state.busy,
                  onClick: function () { retractSubagentRecord(row.id) },
                }, '删除'),
              ),
            )
          }),
        ),
      )

      var egressCard = h(
        Card,
        { title: '出境授权', meta: 'S15 · 记录级', wide: true },
        h(Note, null, '按记录 id 开关 egress.allow。只对 owner_private 生效；conversation_private 永远拒绝。'),
        h('div', { className: 'fm-egress-form' },
          h('input', {
            className: 'fm-input',
            type: 'text',
            placeholder: '记录 id，如 mem_…',
            value: state.egressId,
            onChange: function (event) { patch({ egressId: String(event && event.target ? event.target.value : '') }) },
          }),
          h('input', {
            className: 'fm-input fm-egress-reason',
            type: 'text',
            placeholder: '原因（可选）',
            value: state.egressReason,
            onChange: function (event) { patch({ egressReason: String(event && event.target ? event.target.value : '') }) },
          }),
          h('label', { className: 'fm-check' },
            h('input', {
              type: 'checkbox',
              checked: state.egressAllow === true,
              onChange: function (event) { patch({ egressAllow: Boolean(event && event.target && event.target.checked) }) },
            }),
            '允许出境',
          ),
          h('button', {
            className: 'fm-btn fm-btn-main',
            type: 'button',
            disabled: state.busy,
            onClick: saveEgress,
          }, '保存授权'),
        ),
      )

      var layers = obj(status.layers)
      var layerLine = function (label, value) {
        return h('div', { className: 'fm-layer' }, h('span', { className: 'fm-layer-name' }, label), h('span', { className: 'fm-layer-value' }, value))
      }
      var layerCard =
        status.initialized && layers.L0
          ? h(
              Card,
              { title: '分层 · L0–L3', meta: '注入只用 L0/L1/L2；L3 不进提示段', wide: true },
              h(
                'div',
                { className: 'fm-layers' },
                layerLine('L0 · INDEX', num(layers.L0.items, 0) + ' 条 · 每条 ≤' + num(layers.L0.previewChars, 60) + ' 字'),
                layerLine(
                  'L1 · FACTS',
                  '长期记忆 ' + num(layers.L1.longTerm, 0) + ' · 价值 ' + num(layers.L1.values, 0) + ' · 特质 ' + num(layers.L1.traits, 0),
                ),
                layerLine('L2 · EVENTS', '窗口 ' + num(layers.L2.window, 0) + ' / 上限 ' + num(layers.L2.cap, 0)),
                layerLine('L3 · ARCHIVE', '原始事件 ' + num(layers.L3.rawEvents, 0) + ' · 版本 ' + num(layers.L3.versions, 0)),
              ),
            )
          : null

      var weights = obj(status.weights)
      var weightCard =
        status.initialized && weights.config
          ? h(
              Card,
              { title: '权重 · 强化 · 遗忘', meta: '半衰 ' + num(weights.config.halfLifeDays, 30) + ' 天 · 阈值 ' + num(weights.config.minWeight, 0), wide: true },
              h(Note, null, 'fish_recall 命中一次 +' + num(weights.config.reinforceGain, 0.25) + ' 分，按上次命中半衰；低于阈值只不注入，条目不删。'),
              h(
                'div',
                { className: 'fm-weights' },
                (weights.top ?? []).map(function (row) {
                  return h(
                    'div',
                    { className: 'fm-weight', key: row.id },
                    h('span', { className: 'fm-weight-text' }, str(row.text)),
                    h(
                      'span',
                      { className: 'fm-weight-num' },
                      'w ' + num(row.weight, 0) + (row.hits ? ' · 命中 ' + row.hits : '') + (row.lastAccess ? ' · ' + String(row.lastAccess).slice(5, 10) : ''),
                    ),
                  )
                }),
              ),
              h(Note, null, '低于阈值 ' + num(weights.belowMin, 0) + ' 条（未删） · 总命中 ' + num(weights.hits, 0) + ' 次 · 钉住加成 +' + num(weights.config.pinnedBoost, 0.5)),
            )
          : null

      var advanced = h(
        'details',
        { className: 'fm-fold' },
        h('summary', null, '总览 · 数据源 · 工具与边界'),
        h('div', { className: 'fm-fold-body' }, overview, sourceCard, toolsCard),
      )

      var content = initialized
        ? h('div', { className: 'fm-body' }, attention, pendingCard, subagentCard, egressCard, layerCard, weightCard, memoryCardView, personaCardView, characterCardView, promptCard, transcriptCard, advanced)
        : h(
            'div',
            { className: 'fm-body' },
            attention,
            pendingCard,
            egressCard,
            h(
              Card,
              { title: '还没建卡', meta: '一次建三张', wide: true },
              h(Note, null, '把 profile 的 fishDir 指到大肥鱼状态目录，点右上角「建卡」。'),
              h(Note, null, '要重建就点「重建」——会在版本链尾追加新版本，不覆盖旧版。'),
            ),
            advanced,
          )

      return h('div', { className: 'fm-page' }, header, state.notice ? h(Note, { tone: state.notice.indexOf('失败') >= 0 || state.notice.indexOf('没建成') >= 0 ? 'err' : 'ok' }, state.notice) : null, content)
    }

    // =====================================================================
    // 5. 样式与注册
    // =====================================================================

    var STYLE_ID = 'dsh-whalesong-page-style'
    var CSS = [
      '.fm-page{display:flex;flex-direction:column;gap:14px;padding:4px 2px 28px;color:var(--dsw-alias-label-primary,#1f2328)}',
      '.fm-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}',
      '.fm-title{font-size:18px;font-weight:650;margin:0 0 2px}',
      '.fm-sub{font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280)}',
      '.fm-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.fm-btn{appearance:none;border:1px solid var(--dsw-alias-border-l1,#d8dbe0);background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;border-radius:8px;padding:6px 12px;font-size:13px;cursor:pointer}',
      '.fm-btn:disabled{opacity:.55;cursor:default}',
      '.fm-btn-main{border-color:var(--dsw-alias-brand-primary,#2563eb);color:var(--dsw-alias-brand-primary,#2563eb)}',
      '.fm-btn-warn{border-color:var(--dsw-alias-state-warn-primary,#b45309);color:var(--dsw-alias-state-warn-primary,#b45309)}',
      '.fm-badge{display:inline-flex;align-items:center;border-radius:999px;padding:2px 10px;font-size:12px;border:1px solid transparent}',
      '.fm-badge.ok{color:var(--dsw-alias-state-success-primary,#15803d);border-color:var(--dsw-alias-state-success-primary,#15803d)}',
      '.fm-badge.err{color:var(--dsw-alias-state-error-primary,#b91c1c);border-color:var(--dsw-alias-state-error-primary,#b91c1c)}',
      '.fm-badge.idle{color:var(--dsw-alias-label-secondary,#6b7280);border-color:var(--dsw-alias-border-l1,#d8dbe0)}',
      '.fm-body{display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:14px;align-items:start}',
      '.fm-attention{grid-column:1/-1;display:flex;align-items:center;gap:9px;padding:9px 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1,#e3e5e8);background:var(--dsw-alias-bg-layer-2,#f6f7f8);font-size:12.5px}',
      '.fm-attention-dot{width:8px;height:8px;border-radius:99px;background:currentColor;flex:none}',
      '.fm-attention.ok{color:var(--dsw-alias-state-success-primary,#15803d);border-color:var(--dsw-alias-state-success-primary,#15803d)}',
      '.fm-attention.warn{color:var(--dsw-alias-state-warn-primary,#b45309);border-color:var(--dsw-alias-state-warn-primary,#b45309)}',
      '.fm-attention.err{color:var(--dsw-alias-state-error-primary,#b91c1c);border-color:var(--dsw-alias-state-error-primary,#b91c1c)}',
      '.fm-attention-text{color:var(--dsw-alias-label-primary,#1f2328)}',
'.fm-pending{display:flex;flex-direction:column;gap:8px}',
'.fm-pending-setting{display:flex;gap:8px;align-items:center;font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280);margin:2px 0 6px}',
'.fm-pending-setting input{accent-color:var(--dsw-alias-brand-primary,#2563eb);width:14px;height:14px}',
'.fm-pending-hint{font-size:11px;opacity:.8}',
'.fm-subagent-tools{display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:12px;margin:2px 0 6px}',
'.fm-egress-form{display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:12px}',
'.fm-egress-reason{max-width:180px}',
'.fm-check{display:flex;gap:6px;align-items:center;font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280)}',
'.fm-check input{width:14px;height:14px;accent-color:var(--dsw-alias-brand-primary,#2563eb)}',
'.fm-stack-note{font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280);padding:2px 0 4px}',
'.fm-pending-row.fm-selected{border-color:var(--dsw-alias-brand-primary,#2563eb);background:rgba(37,99,235,.08)}',
'.fm-pending-row{border:1px solid var(--dsw-alias-border-l1,#e3e5e8);border-radius:10px;padding:8px 10px;display:flex;flex-direction:column;gap:6px}',
'.fm-pending-head{display:flex;justify-content:space-between;gap:8px;align-items:center}',
'.fm-pending-id{font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);font-family:ui-monospace,SFMono-Regular,Menlo,monospace}',
'.fm-pending-actions{display:flex;gap:6px;justify-content:flex-end}',
'.fm-tail-row{display:flex;gap:8px;align-items:center}',
'.fm-input{flex:1;min-width:0;padding:6px 9px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1,#e3e5e8);background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#1f2328);font-size:12.5px}',
'.fm-tail-list{display:flex;flex-direction:column;gap:6px;margin-top:8px;max-height:320px;overflow:auto}',
'.fm-tail-item{border:1px solid var(--dsw-alias-border-l1,#e3e5e8);border-radius:8px;padding:6px 8px;display:flex;flex-direction:column;gap:4px}',
      '.fm-layers{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px;padding:4px 2px}',
      '.fm-layer{display:flex;flex-direction:column;gap:3px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1,#e3e5e8);border-radius:8px;background:var(--dsw-alias-bg-layer-2,#f6f7f8)}',
      '.fm-layer-name{font-size:11px;letter-spacing:.06em;color:var(--dsw-alias-label-secondary,#6b7280)}',
      '.fm-layer-value{font-size:12.5px;color:var(--dsw-alias-label-primary,#1f2328)}',
      '.fm-weights{display:grid;gap:6px;padding:2px}',
      '.fm-weight{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:6px 8px;border:1px solid var(--dsw-alias-border-l1,#e3e5e8);border-radius:8px;background:var(--dsw-alias-bg-layer-2,#f6f7f8);overflow:hidden}',
      '.fm-weight-text{flex:1 1 auto;min-width:0;font-size:12.5px;color:var(--dsw-alias-label-primary,#1f2328);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.fm-weight-num{font-size:11.5px;color:var(--dsw-alias-label-secondary,#6b7280);flex:none;white-space:nowrap}',
      '.fm-fold{grid-column:1/-1;border:1px solid var(--dsw-alias-border-l1,#e3e5e8);border-radius:12px;background:var(--dsw-alias-bg-layer-1,#fff);padding:0 4px}',
      '.fm-fold>summary{cursor:pointer;padding:11px 12px;font-size:13px;color:var(--dsw-alias-label-secondary,#6b7280);user-select:none}',
      '.fm-fold-body{padding:0 8px 12px;display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:12px}',
      '.fm-card{background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l1,#e3e5e8);border-radius:12px;padding:14px 16px;min-width:0}',
      '.fm-card.fm-wide{grid-column:1/-1}',
      '.fm-card-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin-bottom:8px}',
      '.fm-card-title{font-size:14px;font-weight:600;margin:0}',
      '.fm-meta{font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280)}',
      '.fm-sub-title{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,#6b7280);margin:12px 0 6px}',
      '.fm-grid2{display:grid;grid-template-columns:minmax(260px,1fr) minmax(260px,1fr);gap:18px}',
      '.fm-kv{display:flex;gap:8px;font-size:12.5px;line-height:1.9;min-width:0}',
      '.fm-k{color:var(--dsw-alias-label-secondary,#6b7280);min-width:64px;flex:none}',
      '.fm-v{min-width:0;overflow-wrap:anywhere}',
      '.fm-cards{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}',
      '.fm-chip-card{border:1px solid var(--dsw-alias-border-l1,#e3e5e8);border-radius:10px;padding:8px 10px;background:var(--dsw-alias-bg-layer-2,transparent)}',
      '.fm-chip-name{font-size:12.5px;font-weight:600}',
      '.fm-chip-meta{font-size:11.5px;color:var(--dsw-alias-label-secondary,#6b7280);margin-top:2px}',
      '.fm-chip-hash{font-family:ui-monospace,Consolas,monospace;font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);margin-top:2px}',
      '.fm-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px}',
      '.fm-li{font-size:12.5px;line-height:1.6;overflow-wrap:anywhere}',
      '.fm-note{font-size:12.5px;line-height:1.7;color:var(--dsw-alias-label-secondary,#6b7280);margin:6px 0}',
      '.fm-note.err{color:var(--dsw-alias-state-error-primary,#b91c1c)}',
      '.fm-note.ok{color:var(--dsw-alias-state-success-primary,#15803d)}',
      '.fm-plan{display:flex;flex-direction:column;gap:8px;border:1px solid var(--dsw-alias-border-l1,#e3e5e8);border-radius:8px;padding:10px;background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.02))}',
'.fm-plan-head{font-size:12px;color:var(--dsw-alias-text-2,#666);line-height:1.5;word-break:break-word}',
'.fm-plan-layers{display:flex;flex-direction:column;gap:5px}',
'.fm-plan-row{display:grid;grid-template-columns:76px minmax(0,1fr) auto;gap:8px;align-items:center;font-size:12px}',
      '.fm-budget{margin-top:2px;border:1px solid var(--dsw-alias-border-l1,#e3e5e8);border-radius:8px;padding:10px;background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.02))}',
      '.fm-budget-title{font-size:12px;color:var(--dsw-alias-label-secondary,#666);margin-bottom:6px}',
      '.fm-budget-row{display:grid;grid-template-columns:76px 120px minmax(0,1fr);gap:8px;align-items:center;font-size:12px;margin-top:6px}',
      '.fm-budget-row label{color:var(--dsw-alias-label-secondary,#666)}',
      '.fm-budget-total,.fm-budget-cap{padding:4px 6px;font-size:12px}',
      '.fm-budget-hint{color:var(--dsw-alias-label-secondary,#888);font-size:11.5px}',
      '.fm-budget button{margin-top:10px}',
'.fm-plan-name{color:var(--dsw-alias-text-2,#666)}',
'.fm-plan-bar{height:6px;border-radius:999px;background:var(--dsw-alias-bg-layer-1,#eee);overflow:hidden}',
'.fm-plan-fill{display:block;height:100%;border-radius:999px;background:var(--dsw-alias-brand-1,#4a7cff)}',
'.fm-plan-num{white-space:nowrap;color:var(--dsw-alias-text-2,#666);font-variant-numeric:tabular-nums}',
'.fm-prompt-wrap{display:flex;flex-direction:column;gap:8px}',
      '.fm-prompt{max-height:46vh;overflow:auto;white-space:pre-wrap;word-break:break-word;background:var(--dsw-alias-bg-layer-2,#f6f7f8);border:1px solid var(--dsw-alias-border-l1,#e3e5e8);border-radius:10px;padding:12px 14px;margin:0;font-family:ui-monospace,Consolas,monospace;font-size:12px;line-height:1.75}',
      '.fm-prompt-foot{display:flex;gap:10px;align-items:center}',
      '.fm-empty{font-size:12.5px;color:var(--dsw-alias-label-secondary,#6b7280);padding:4px 0}',
      '.fm-mem,.fm-event{display:flex;gap:8px;align-items:baseline}',
      '.fm-mem-text{min-width:0}',
      '.fm-tag{flex:none;font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);background:var(--dsw-alias-bg-layer-2,#f3f4f6);border-radius:5px;padding:1px 6px;white-space:nowrap}',
      '.fm-tiers{display:flex;flex-wrap:wrap;gap:6px}',
      '.fm-tier{font-size:11.5px;border:1px solid var(--dsw-alias-border-l1,#e3e5e8);border-radius:999px;padding:2px 9px;color:var(--dsw-alias-label-secondary,#6b7280)}',
      '.fm-bars{display:flex;flex-direction:column;gap:6px}',
      '.fm-bar-row{display:grid;grid-template-columns:56px 1fr 32px;align-items:center;gap:8px;font-size:12px}',
      '.fm-bar-label{color:var(--dsw-alias-label-secondary,#6b7280)}',
      '.fm-bar-track{height:7px;border-radius:99px;background:var(--dsw-alias-bg-layer-2,#f1f2f4);overflow:hidden}',
      '.fm-bar-fill{display:block;height:100%;border-radius:99px;background:var(--dsw-alias-brand-primary,#2563eb)}',
      '.fm-bar-value{text-align:right;font-variant-numeric:tabular-nums}',
      '.fm-identity{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:2px 12px}',
      '.fm-traits{display:flex;flex-wrap:wrap;gap:6px}',
      '.fm-trait{font-size:12px;border-radius:999px;padding:3px 10px;background:var(--dsw-alias-bg-layer-2,#f3f4f6);border:1px solid var(--dsw-alias-border-l1,#e3e5e8)}',
      '.fm-trait em{font-style:normal;color:var(--dsw-alias-label-secondary,#6b7280)}',
      '.fm-speech{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:2px 12px}',
      '.fm-files{display:flex;flex-direction:column;gap:4px;margin:6px 0 8px}',
      '.fm-file{display:grid;grid-template-columns:64px 1fr 74px 40px;align-items:center;gap:8px;font-size:12px}',
      '.fm-file-path{font-family:ui-monospace,Consolas,monospace;font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);overflow:hidden;text-overflow:ellipsis}',
      '.fm-file-bytes{text-align:right;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary,#6b7280)}',
      '.fm-tools{display:flex;flex-direction:column;gap:6px}',
      '.fm-tool{display:grid;grid-template-columns:132px 32px 1fr;gap:8px;align-items:baseline;font-size:12.5px}',
      '.fm-tool-perm{font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280)}',
      '.fm-tool-desc{color:var(--dsw-alias-label-secondary,#6b7280)}',
      '.fm-anchor{display:block;border-left:2px solid var(--dsw-alias-border-l2,#cfd3d8);padding-left:8px;color:var(--dsw-alias-label-secondary,#6b7280)}',
    ].join('\n')

    function apply(ctx) {
      ctx.effect(function () {
        if (typeof document === 'undefined') return
        var style = document.createElement('style')
        style.id = STYLE_ID
        style.textContent = CSS
        document.head.appendChild(style)
        return function () {
          if (style.parentNode) style.parentNode.removeChild(style)
        }
      }, 'dsh-whalesong: page styles')

      ctx.slots.inject('settings.section', function () {
        var section = ctx.slots.register(
          {
            name: 'settings.section',
            id: 'whalesong',
            order: 49,
            label: function () {
              return '鲸歌 · 记忆'
            },
          },
          function () {
            return h(Boundary, null, h(Page, null))
          },
        )
        return function () {
          if (typeof section === 'function') section()
        }
      })
    }

    module.exports = {
      name: 'whalesong-page',
      inject: ['slots'],
      apply: apply,
    }
    return module.exports
  },
})
