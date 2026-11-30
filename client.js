window.__ModuleLoader__.load({
  id: '@local/dsh-auto-session-groups',
  factory: require => {
    const React = require('react')
    const e = React.createElement
    const module = { exports: {} }
    const exports = module.exports

    const ROW_KEY = '@local/dsh-auto-session-groups#auto-session-groups'
    const SELF_ID = 'auto-session-groups'
    const API = {
      state: '/dsh-auto-session-groups/api/state',
      config: '/dsh-auto-session-groups/api/config',
      organize: '/dsh-auto-session-groups/api/organize',
      job: '/dsh-auto-session-groups/api/job',
      undo: '/dsh-auto-session-groups/api/undo',
    }
    const STATUS_TEXT = {
      idle: '空闲',
      running: '整理中',
      applied: '整理完成',
      partial: '部分完成',
      failed: '整理失败',
      'dry-run': '预演完成（未写入）',
      undone: '撤销完成',
      unknown: '状态未知',
    }
    const NUMERIC_BOUNDS = {
      maxFolders: [1, 8],
      minFolderSize: [1, 10],
      evidenceChars: [400, 6000],
      maxTitleBytes: [24, 80],
      maxTokens: [512, 32768],
      timeoutMs: [1000, 600000],
      concurrency: [1, 8],
      sweepMs: [0, 86400000],
    }

    async function getJson(url, init = {}, timeoutMs = 15000) {
      const controller = new AbortController()
      const timer = window.setTimeout(() => controller.abort(), timeoutMs)
      const externalAbort = () => controller.abort()
      init.signal?.addEventListener('abort', externalAbort, { once: true })
      try {
        const response = await fetch(url, { credentials: 'same-origin', ...init, signal: controller.signal })
        const body = await response.json().catch(() => ({}))
        if (!response.ok || body?.ok !== true) throw new Error(body?.error ?? `HTTP ${response.status}`)
        return body
      } catch (error) {
        if (controller.signal.aborted && init.signal?.aborted !== true) throw new Error('请求超时，请重试')
        throw error
      } finally {
        window.clearTimeout(timer)
        init.signal?.removeEventListener('abort', externalAbort)
      }
    }

    const post = (url, payload, signal) => getJson(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload ?? {}),
      signal,
    })

    const css = {
      root: { display: 'flex', flexDirection: 'column', gap: '18px', fontSize: '13px', lineHeight: 1.6, minWidth: 0, overflowWrap: 'anywhere', color: 'var(--dsw-alias-label-primary, inherit)' },
      section: { display: 'flex', flexDirection: 'column', gap: '10px', padding: '14px 16px', borderRadius: '10px', minWidth: 0, overflowWrap: 'anywhere', border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.25))' },
      h: { fontSize: '13px', fontWeight: 600, margin: 0 },
      sub: { fontSize: '12px', minWidth: 0, overflowWrap: 'anywhere', color: 'var(--dsw-alias-label-tertiary, #8b9198)', margin: 0 },
      row: { display: 'flex', gap: '8px', alignItems: 'flex-end', flexWrap: 'wrap', minWidth: 0 },
      field: { display: 'flex', flexDirection: 'column', gap: '4px', flex: '1 1 140px', minWidth: 0 },
      label: { fontSize: '12px', color: 'var(--dsw-alias-label-tertiary, #8b9198)' },
      input: { height: '34px', padding: '0 8px', borderRadius: '6px', fontSize: '16px', font: 'inherit', color: 'inherit', background: 'var(--dsw-alias-bg-module-platform, rgba(128,128,128,.1))', border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.3))' },
      textarea: { minHeight: '150px', padding: '8px 10px', borderRadius: '6px', fontSize: '16px', font: 'inherit', color: 'inherit', background: 'var(--dsw-alias-bg-module-platform, rgba(128,128,128,.1))', border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.3))', resize: 'vertical' },
      button: { minHeight: '36px', padding: '0 12px', borderRadius: '6px', cursor: 'pointer', font: 'inherit', fontSize: '13px', color: 'inherit', background: 'var(--dsw-alias-interactive-bg-secondary, rgba(128,128,128,.16))', border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.3))' },
      primary: { minHeight: '40px', padding: '0 16px', borderRadius: '6px', cursor: 'pointer', font: 'inherit', fontSize: '13px', fontWeight: 600, color: '#fff', background: 'var(--dsw-alias-state-business-primary, #2f6feb)', border: 'none' },
      mini: { minHeight: '30px', padding: '0 8px', borderRadius: '5px', cursor: 'pointer', font: 'inherit', fontSize: '12px', color: 'inherit', background: 'transparent', border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.3))' },
      check: { display: 'flex', gap: '8px', alignItems: 'center', minWidth: 0, overflowWrap: 'anywhere' },
      list: { display: 'flex', flexDirection: 'column', gap: '6px', margin: 0, padding: 0, minWidth: 0, listStyle: 'none' },
      card: { padding: '10px 12px', borderRadius: '8px', minWidth: 0, overflowWrap: 'anywhere', border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.22))' },
      badge: { display: 'inline-flex', padding: '1px 7px', borderRadius: '999px', fontSize: '11px', background: 'var(--dsw-alias-interactive-bg-secondary, rgba(128,128,128,.16))' },
    }

    function numberField(key, label, value, onChange, min = 0, max = 999999, step = 1) {
      return e('label', { key, style: css.field }, [
        e('span', { style: css.label }, label),
        e('input', {
          className: 'asg-input', type: 'number', min, max, step, value,
          style: css.input,
          onChange: event => onChange(key, event.target.value === '' ? '' : Number(event.target.value)),
        }),
      ])
    }

    function validateDraft(draft) {
      for (const [key, [min, max]] of Object.entries(NUMERIC_BOUNDS)) {
        if (draft[key] === '' || draft[key] === null || draft[key] === undefined) return `${key} 不能为空`
        const value = Number(draft[key])
        if (!Number.isInteger(value) || value < min || value > max) return `${key} 必须是 ${min}–${max} 的整数`
      }
      const confidence = Number(draft.confidenceThreshold)
      if (draft.confidenceThreshold === '' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) return '最低置信度必须在 0–1 之间'
      return ''
    }

    function statusMessage(body) {
      const status = STATUS_TEXT[body.status] ?? body.status
      const counts = `应用 ${body.applied ?? 0}，跳过 ${body.skipped ?? 0}，失败 ${body.failed ?? 0}，过期 ${body.stale ?? 0}，未归类 ${body.ungrouped ?? 0}`
      return `${status}：${counts}${body.error ? `；${body.error}` : ''}`
    }

    function ConfigPage() {
      const [data, setData] = React.useState(null)
      const [draft, setDraft] = React.useState({})
      const [dirty, setDirty] = React.useState(false)
      const [provider, setProvider] = React.useState('')
      const [model, setModel] = React.useState('')
      const [manualRoute, setManualRoute] = React.useState('')
      const [operation, setOperation] = React.useState('idle')
      const [message, setMessage] = React.useState('')
      const [scope, setScope] = React.useState('visible')
      const [jobId, setJobId] = React.useState(null)
      const [pollNonce, setPollNonce] = React.useState(0)
      const [job, setJob] = React.useState(null)
      const [loadError, setLoadError] = React.useState('')

      const refreshData = async ({ syncDraft = false, signal } = {}) => {
        const body = await getJson(API.state, { signal })
        setData(body)
        setLoadError('')
        if (syncDraft) {
          setDraft(body.config ?? {})
          setDirty(false)
        }
        if (body.activeJob) {
          setJobId(body.activeJob)
          setPollNonce(value => value + 1)
          setOperation('running')
          setJob({ status: 'running' })
        } else if (jobId === null && body.plans?.[0]) {
          setJob(body.plans[0])
        }
        return body
      }

      React.useEffect(() => {
        const controller = new AbortController()
        void refreshData({ syncDraft: true, signal: controller.signal }).catch(error => {
          if (!controller.signal.aborted) setLoadError(error.message)
        })
        return () => controller.abort()
      }, [])

      React.useEffect(() => {
        if (operation !== 'idle') return
        const controller = new AbortController()
        let timer
        const poll = async () => {
          try {
            const body = await getJson(`${API.job}?items=0`, { signal: controller.signal }, 10000)
            if (controller.signal.aborted) return
            if (body.status === 'running') {
              setJobId(body.jobId)
              setPollNonce(value => value + 1)
              setOperation('running')
              setJob(body)
              return
            }
            timer = window.setTimeout(poll, 5000)
          } catch (error) {
            if (controller.signal.aborted) return
            timer = window.setTimeout(poll, 8000)
          }
        }
        timer = window.setTimeout(poll, 1500)
        return () => { controller.abort(); window.clearTimeout(timer) }
      }, [operation])

      React.useEffect(() => {
        if (jobId === null) return
        const controller = new AbortController()
        let timer
        let retry = 0
        const poll = async () => {
          try {
            const compact = await getJson(`${API.job}?id=${encodeURIComponent(jobId)}&items=0`, { signal: controller.signal })
            if (controller.signal.aborted) return
            retry = 0
            setJob(compact)
            if (compact.status === 'running') {
              timer = window.setTimeout(poll, 1000)
              return
            }
            const full = await getJson(`${API.job}?id=${encodeURIComponent(jobId)}&items=1`, { signal: controller.signal })
            if (controller.signal.aborted) return
            setJob(full)
            setOperation('idle')
            setMessage(statusMessage(full))
            await refreshData({ signal: controller.signal })
          } catch (error) {
            if (controller.signal.aborted) return
            retry += 1
            const delay = Math.min(1000 * 2 ** Math.min(retry, 4), 10000)
            setMessage(`轮询失败：${error.message}；${Math.round(delay / 1000)} 秒后重试`)
            timer = window.setTimeout(poll, delay)
          }
        }
        timer = window.setTimeout(poll, 300)
        return () => { controller.abort(); window.clearTimeout(timer) }
      }, [jobId, pollNonce])

      const patch = (key, value) => {
        setDraft(current => ({ ...current, [key]: value }))
        setDirty(true)
      }
      const save = async () => {
        const validation = validateDraft(draft)
        if (validation) { setMessage(validation); return }
        setOperation('saving')
        setMessage('')
        try {
          const body = await post(API.config, draft)
          setDraft(body.config)
          setDirty(false)
          setMessage('设置已保存')
          await refreshData()
        } catch (error) {
          setMessage(error.message)
        } finally {
          setOperation('idle')
        }
      }
      const run = async dryRun => {
        if (dirty) { setMessage('设置已修改，请先保存后再整理'); return }
        setOperation('running')
        setMessage('')
        try {
          const body = await post(API.organize, { scope, dryRun })
          setJobId(body.jobId)
          setPollNonce(value => value + 1)
          setJob({ status: 'running' })
        } catch (error) {
          setOperation('idle')
          setMessage(error.message)
        }
      }
      const undo = async () => {
        const planId = undoablePlans[0]?.planId
        if (!planId) return
        setOperation('undoing')
        setMessage('')
        try {
          const body = await post(API.undo, { planId })
          setJobId(body.jobId)
          setPollNonce(value => value + 1)
          setJob({ status: 'running' })
        } catch (error) {
          setOperation('idle')
          setMessage(error.message)
        }
      }

      if (data === null) return e('div', { style: css.root }, loadError
        ? e('div', { role: 'alert' }, [loadError, e('button', { className: 'asg-button', style: css.button, onClick: () => window.location.reload() }, '重试')])
        : '正在读取智能整理设置…')

      const providers = data.providers ?? []
      const providerModels = providers.find(entry => entry.id === provider)?.models ?? []
      const workspaces = data.workspaces ?? []
      const taxonomies = data.taxonomies ?? []
      const plans = data.plans ?? []
      const undoablePlans = plans.filter(plan => ['applied', 'partial', 'failed'].includes(plan.status) && (plan.applied ?? 0) > 0)
      const selectedWorkspaces = new Set(draft.workspaces ?? [])
      const knownPaths = new Set(workspaces.map(entry => entry.path))
      const staleWorkspaces = (draft.workspaces ?? []).filter(path => !knownPaths.has(path))
      const busy = operation !== 'idle'
      const actionLabel = operation === 'saving' ? '保存中…' : operation === 'undoing' ? '撤销中…' : operation === 'running' ? '整理中…' : '一键整理'
      const addRoute = route => {
        const text = String(route ?? '').trim()
        const slash = text.indexOf('/')
        if (slash <= 0 || slash === text.length - 1) { setMessage('模型候选必须写成 provider/model'); return }
        patch('models', [...new Set([...(draft.models ?? []), text])])
        setManualRoute('')
        setModel('')
      }
      const moveModel = (index, delta) => {
        const models = [...(draft.models ?? [])]
        const target = index + delta
        if (target < 0 || target >= models.length) return
        ;[models[index], models[target]] = [models[target], models[index]]
        patch('models', models)
      }

      return e('div', { style: css.root }, [
        e('style', { key: 'responsive' }, '@media (pointer: coarse) { .asg-input { min-height: 42px !important; } .asg-button { min-height: 42px !important; } }'),
        e('section', { key: 'actions', style: css.section, 'aria-busy': operation === 'running' }, [
          e('h3', { style: css.h }, '一键整理'),
          e('p', { style: css.sub }, 'AI 先按工作区设计语义抽屉，再读取会话内容逐条归类。默认处理左侧可见会话，不改工作区和归档状态。'),
          dirty ? e('p', { role: 'status', style: css.sub }, '设置已修改，保存后才能运行整理。') : null,
          e('div', { style: css.row }, [
            e('label', { key: 'scope', style: css.field }, [
              e('span', { style: css.label }, '范围'),
              e('select', { className: 'asg-input', value: scope, style: css.input, onChange: event => setScope(event.target.value) }, [
                e('option', { key: 'visible', value: 'visible' }, '左侧可见会话'),
                e('option', { key: 'all', value: 'all-workspaces' }, '包含归档会话'),
              ]),
            ]),
            e('button', { key: 'run', className: 'asg-button', style: css.primary, disabled: busy || dirty || data.config?.enabled === false, onClick: () => void run(false) }, actionLabel),
            e('button', { key: 'dry', className: 'asg-button', style: css.button, disabled: busy || dirty || data.config?.enabled === false, onClick: () => void run(true) }, '预演一次'),
            e('button', { key: 'undo', className: 'asg-button', style: css.button, disabled: busy || undoablePlans.length === 0, onClick: () => void undo() }, '撤销最近一次成功整理'),
          ]),
          message ? e('p', { key: 'msg', role: /失败|超时|不能|必须/.test(message) ? 'alert' : 'status', 'aria-live': 'polite', style: css.sub }, message) : null,
          job ? e('div', { key: 'job', style: css.card, 'aria-live': 'polite' }, [
            e('div', { style: css.row }, [
              e('strong', null, STATUS_TEXT[job.status] ?? job.status),
              ...['total', 'applied', 'pending', 'skipped', 'failed', 'stale', 'ungrouped'].map(key => e('span', { key, style: css.badge }, `${key} ${job[key] ?? 0}`)),
            ]),
            job.error ? e('p', { role: 'alert', style: css.sub }, job.error) : null,
            ...(job.items ?? []).slice(0, 30).map(item => e('div', { key: item.sessionId, style: css.sub },
              `${item.status} · ${item.beforeTitle || '[无标题]'} → ${item.afterTitle ?? '[保持]'}${item.reason ? `；${item.reason}` : ''}${item.error ? `；${item.error}` : ''}`)),
            (job.items?.length ?? 0) > 30 ? e('p', { style: css.sub }, `仅展示前 30 条，共 ${job.items.length} 条。`) : null,
          ]) : null,
        ]),

        e('section', { key: 'models', style: css.section }, [
          e('h3', { style: css.h }, '分类模型'),
          e('p', { style: css.sub }, '候选按顺序尝试；留空使用部署默认模型。模型只做分类，不参与会话正文生成。'),
          e('div', { style: css.row }, [
            e('label', { key: 'provider', style: css.field }, [
              e('span', { style: css.label }, 'Provider'),
              e('select', { className: 'asg-input', value: provider, style: css.input, onChange: event => { setProvider(event.target.value); setModel('') } },
                [e('option', { key: '', value: '' }, '选择 provider'), ...providers.map(entry => e('option', { key: entry.id, value: entry.id }, entry.id))]),
            ]),
            e('label', { key: 'model', style: css.field }, [
              e('span', { style: css.label }, 'Model'),
              e('select', { className: 'asg-input', value: model, style: css.input, onChange: event => setModel(event.target.value) },
                [e('option', { key: '', value: '' }, '选择 model'), ...providerModels.map(entry => e('option', { key: entry.id, value: entry.id }, entry.name || entry.id))]),
            ]),
            e('button', { key: 'add', className: 'asg-button', style: css.button, onClick: () => addRoute(`${provider}/${model}`) }, '加入候选'),
          ]),
          e('div', { style: css.row }, [
            e('input', { key: 'manual', className: 'asg-input', value: manualRoute, style: { ...css.input, flex: '1 1 220px' }, placeholder: '手动填写 provider/model', onChange: event => setManualRoute(event.target.value) }),
            e('button', { key: 'manual-add', className: 'asg-button', style: css.button, onClick: () => addRoute(manualRoute) }, '手动加入'),
          ]),
          e('ul', { style: css.list }, (draft.models ?? []).map((route, index) => e('li', { key: route, style: css.row }, [
            e('span', { key: 'route', style: css.card }, `${index + 1}. ${route}`),
            e('button', { key: 'up', className: 'asg-button', style: css.mini, disabled: index === 0, onClick: () => moveModel(index, -1) }, '上移'),
            e('button', { key: 'down', className: 'asg-button', style: css.mini, disabled: index === (draft.models ?? []).length - 1, onClick: () => moveModel(index, 1) }, '下移'),
            e('button', { key: 'remove', className: 'asg-button', style: css.mini, onClick: () => patch('models', draft.models.filter(item => item !== route)) }, '移除'),
          ]))),
        ]),

        e('section', { key: 'policy', style: css.section }, [
          e('h3', { style: css.h }, '分类策略'),
          e('p', { style: css.sub }, '留空使用默认策略。模型会自行设计抽屉名、合并同义分类并在证据不足时保留原分类。'),
          e('textarea', { className: 'asg-input', value: draft.prompt ?? '', style: css.textarea, placeholder: data.defaultPrompt, onChange: event => patch('prompt', event.target.value) }),
        ]),

        e('section', { key: 'params', style: css.section }, [
          e('h3', { style: css.h }, '整理参数'),
          e('div', { style: css.row }, [
            numberField('maxFolders', '最多抽屉数', draft.maxFolders ?? 6, patch, 1, 8),
            numberField('minFolderSize', '新抽屉最小成员数', draft.minFolderSize ?? 2, patch, 1, 10),
            numberField('confidenceThreshold', '最低置信度', draft.confidenceThreshold ?? 0.75, patch, 0, 1, 0.05),
            numberField('evidenceChars', '单条摘要字符上限', draft.evidenceChars ?? 1200, patch, 400, 6000),
            numberField('maxTitleBytes', '标题字节上限', draft.maxTitleBytes ?? 80, patch, 24, 80),
            numberField('maxTokens', '模型输出上限', draft.maxTokens ?? 4096, patch, 512, 32768),
            numberField('timeoutMs', '超时毫秒', draft.timeoutMs ?? 60000, patch, 1000, 600000),
            numberField('concurrency', '并发数', draft.concurrency ?? 2, patch, 1, 8),
            numberField('sweepMs', '兜底扫描间隔', draft.sweepMs ?? 300000, patch, 0, 86400000),
          ]),
          e('label', { style: css.check }, [
            e('input', { type: 'checkbox', checked: draft.includeSubagents === true, onChange: event => patch('includeSubagents', event.target.checked) }),
            '包含工作区内的子代理会话',
          ]),
          e('label', { style: css.check }, [
            e('input', { type: 'checkbox', checked: draft.enabled !== false, onChange: event => patch('enabled', event.target.checked) }),
            '启用智能整理（含手动）',
          ]),
          e('button', { key: 'save', className: 'asg-button', style: css.primary, disabled: busy || !data.writable, onClick: () => void save() }, '保存设置'),
          !data.writable ? e('p', { style: css.sub }, '此 profile 不支持写入插件配置。') : null,
        ]),

        e('section', { key: 'workspaces', style: css.section }, [
          e('h3', { style: css.h }, '参与工作区'),
          e('p', { style: css.sub }, '一个都不勾表示全部工作区。'),
          e('button', { key: 'clear', className: 'asg-button', style: css.button, onClick: () => patch('workspaces', []) }, '清空选择（全部工作区）'),
          e('div', { style: css.list }, workspaces.map(entry => e('label', { key: entry.path, style: css.check }, [
            e('input', {
              type: 'checkbox',
              checked: selectedWorkspaces.has(entry.path),
              onChange: event => {
                const next = new Set(selectedWorkspaces)
                if (event.target.checked) next.add(entry.path)
                else next.delete(entry.path)
                patch('workspaces', [...next])
              },
            }),
            `${entry.title} · ${entry.sessions} 条`,
          ]))),
          ...staleWorkspaces.map(path => e('label', { key: `stale-${path}`, style: css.check }, [
            e('input', { type: 'checkbox', checked: true, onChange: () => patch('workspaces', draft.workspaces.filter(item => item !== path)) }),
            `已失效：${path}`,
          ])),
        ]),

        e('section', { key: 'taxonomies', style: css.section }, [
          e('h3', { style: css.h }, '当前抽屉'),
          taxonomies.length === 0 ? e('p', { style: css.sub }, '还没有 taxonomy，先运行一次一键整理。') : null,
          ...taxonomies.map(taxonomy => e('div', { key: taxonomy.workspaceId, style: css.card }, [
            e('strong', null, taxonomy.title),
            e('p', { style: css.sub }, taxonomy.folders.map(folder => `${folder.name}（${folder.description}）`).join('；')),
          ])),
        ]),
      ])
    }

    function ConfigEntry(props) {
      if (props.view === 'summary') return e('p', { style: css.sub }, 'AI 按会话内容生成抽屉分组，支持一键整理、预演和撤销。')
      return e(ConfigPage)
    }

    function OrganizeButton() {
      const [state, setState] = React.useState({ busy: false, text: '✦', title: '一键智能整理' })
      const [error, setError] = React.useState('')
      React.useEffect(() => {
        const controller = new AbortController()
        let timer
        const poll = async () => {
          try {
            const body = await getJson(`${API.job}?items=0`, { signal: controller.signal }, 10000)
            if (controller.signal.aborted) return
            if (body.status === 'running') {
              setState({ busy: true, text: '…', title: `整理中 ${body.applied ?? 0}/${body.total ?? 0}` })
              timer = window.setTimeout(poll, 1200)
            } else {
              setState({ busy: false, text: '✦', title: body.status === 'idle' ? '一键智能整理' : `${STATUS_TEXT[body.status] ?? body.status}，点击开始新一轮` })
              timer = window.setTimeout(poll, 5000)
            }
          } catch (pollError) {
            if (controller.signal.aborted) return
            timer = window.setTimeout(poll, 8000)
          }
        }
        timer = window.setTimeout(poll, 1200)
        return () => { controller.abort(); window.clearTimeout(timer) }
      }, [])
      React.useEffect(() => {
        if (!error) return
        const timer = window.setTimeout(() => setError(''), 5000)
        return () => window.clearTimeout(timer)
      }, [error])
      const click = async () => {
        if (state.busy) return
        setState({ busy: true, text: '…', title: '正在启动整理' })
        setError('')
        try {
          await post(API.organize, { scope: 'visible', dryRun: false })
        } catch (startError) {
          setState({ busy: false, text: '✦', title: '一键智能整理' })
          setError(startError.message)
        }
      }
      const baseStyle = {
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        width: '32px', height: '32px', padding: 0, borderRadius: '6px', cursor: 'pointer',
        color: 'inherit', background: 'transparent', border: '1px solid transparent',
      }
      return e(React.Fragment, null, [
        e('button', {
          key: 'button', type: 'button', 'data-agroup-btn': 'footer',
          onClick: () => void click(), title: state.title, 'aria-label': '一键智能整理', 'aria-busy': state.busy,
          style: { ...baseStyle, opacity: state.busy ? 0.6 : 0.85 },
        }, state.text),
        error ? e('div', { key: 'error', role: 'alert', style: { position: 'fixed', right: '16px', bottom: '16px', maxWidth: 'min(360px, 80vw)', padding: '10px 12px', borderRadius: '8px', background: 'var(--dsw-alias-state-danger, #c0392b)', color: '#fff', zIndex: 1000 } }, error) : null,
      ])
    }

    function apply(ctx) {
      const slots = ctx?.slots
      if (typeof slots?.inject !== 'function') return
      try {
        slots.inject('plugins.row.config', () => slots.register({ name: 'plugins.row.config', key: ROW_KEY }, ConfigEntry))
      } catch (error) {
        console.warn('[auto-session-groups] plugins.row.config 注册失败:', error)
      }
      try {
        slots.inject('settings.plugins.tab', () => slots.register({ name: 'settings.plugins.tab', id: SELF_ID, order: 60, label: () => '智能整理' }, ConfigPage))
      } catch (error) {
        console.warn('[auto-session-groups] settings.plugins.tab 注册失败:', error)
      }
      try {
        slots.inject('sidebar.footer.action', () => slots.register({ name: 'sidebar.footer.action', id: SELF_ID, order: 30, label: () => '智能整理' }, OrganizeButton))
      } catch (error) {
        console.warn('[auto-session-groups] sidebar.footer.action 注册失败:', error)
      }
    }

    exports.apply = apply
    exports.inject = ['slots']
    return module.exports
  },
})
