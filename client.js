/**
 * Client half of「移出会话」.
 *
 * 往会话行 `…` 菜单（slot: sidebar.workspaces.session.menu.item）里加一项。
 * 外部行统一排在菜单 footer（内置 Archive）之前，order 500 只决定外部行之间的先后。
 *
 * 交互设计：**不做弹窗**，改成"点两次"——
 *   第一次点击 → 本行变成「再点一次确认移出」
 *   第二次点击 → 调 host 的 POST /api/session.move-out
 * 这样既不依赖 webview 里的 window.confirm（那边常被禁用），又防误点；
 * 出错时错误信息直接显示在这一行上，菜单不关，可以重试。
 *
 * 成功后立刻关菜单，行由 host 广播的 `api-session/removed` 移除；
 * 活会话会被 host 以 409 拒绝（搬运会打断它的持久化），这里只负责把原因显示出来。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-session-move-out',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState } = React;

    // primitives 提供官方菜单行组件与图标；拿不到就降级成朴素按钮（不影响功能）
    let primitives = null;
    try {
      primitives = require('@deepseek-ai/dsh-client-ui-primitives');
    } catch (error) {
      primitives = null;
    }

    const LABELS = {
      idle: '移出会话',
      confirm: '再点一次确认移出',
      moving: '正在移出…',
      // 旧版 host 仍会移出活会话并回 live:true；重启 host 前遇到这种响应要如实提示。
      legacy: '已移出，但会话仍活跃：请重启 dsh web',
    };

    /**
     * 客户端会话服务（注入后由 apply 捕获）。
     * 行消失靠 host 的 `api-session/removed`（会重放到在途拉取之上），
     * 所以这里只在成功后静默补拉一次，作为事件通道失效时的兜底。
     */
    let sessionsService = null;

    function refreshQuietly() {
      const svc = sessionsService;
      if (!svc || typeof svc.refresh !== 'function') return;
      try {
        void Promise.resolve(svc.refresh()).catch(() => {});
      } catch {
        /* 失败退化成"下次刷新页面才消失"，不影响移出本身 */
      }
    }

    /** 用垃圾桶图标；当前前端里只有它和归档图标存在（归档图标会同款撞脸）。 */
    function pickIcon() {
      if (!primitives) return null;
      const Icon = primitives.IconTrashOutlineRegular ?? primitives.IconArchiveOutlineRegular;
      return typeof Icon === 'function' ? h(Icon, {}) : null;
    }

    /** 调 host 的移出接口。 */
    async function moveOut(sessionId, title) {
      const response = await fetch('/api/session.move-out', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId, title }),
      });
      let payload = {};
      try {
        payload = await response.json();
      } catch {
        /* 非 JSON 响应下面按 HTTP 状态报错 */
      }
      if (!response.ok || payload.ok !== true) {
        throw new Error(payload.error || `HTTP ${response.status}`);
      }
      return payload;
    }

    /**
     * 一个菜单行。
     * @param props - slot 的 owner share：sessionId / displayTitle（+ 菜单开合 hook）。
     */
    function MoveOutMenuItem(props) {
      const { sessionId, displayTitle } = props;
      const [phase, setPhase] = useState('idle');
      const [failure, setFailure] = useState('');

      // slot 契约保证每次都注入这个 hook（hookContext: MenuOpenState），无条件调用。
      const [, setMenuOpen] = props.useMenuOpenState();

      const activate = async () => {
        if (phase === 'moving' || phase === 'legacy') return;
        if (phase !== 'confirm') {
          setFailure('');
          setPhase('confirm');
          return;
        }
        setPhase('moving');
        try {
          const payload = await moveOut(sessionId, displayTitle);
          if (payload && payload.live === true) {
            // 兼容旧 host（活会话照搬）：文件已经移走，但持久化已被打断，不能当成成功。
            setPhase('legacy');
            return;
          }
          // 先关菜单：不把关闭押在列表刷新上（拉取慢时菜单会一直卡在“正在移出…”）。
          setMenuOpen(false);
          if (payload && payload.warning) {
            // 文件已移走、清单没写成：菜单已经关了，至少把原因留在控制台。
            console.warn(`[session-move-out] ${payload.warning}`);
          }
          refreshQuietly();
        } catch (error) {
          setFailure(error && error.message ? error.message : String(error));
          setPhase('error');
        }
      };

      const label =
        phase === 'confirm' ? LABELS.confirm
        : phase === 'moving' ? LABELS.moving
        : phase === 'legacy' ? LABELS.legacy
        : phase === 'error' ? `移出失败：${failure}`
        : LABELS.idle;

      const MenuItemButton = primitives && primitives.MenuItemButton;
      if (typeof MenuItemButton === 'function') {
        return h(MenuItemButton, {
          icon: phase === 'idle' ? pickIcon() : null,
          danger: true,           // 红色警示：这一项会把会话从列表里拿掉
          separatorBefore: true,  // 上面加一条分隔线，与常规操作分组
          disabled: phase === 'moving',
          onSelect: activate,
          children: label,
        });
      }

      // 降级：没有 primitives 时的朴素行（颜色继承主题，不写死）。
      // 前端 seed 里 primitives 恒存在，这段实际不会走；保留时也按菜单项语义补 role/disabled。
      return h(
        'button',
        {
          type: 'button',
          role: 'menuitem',
          disabled: phase === 'moving',
          'aria-disabled': phase === 'moving' || undefined,
          onClick: (event) => {
            event.stopPropagation();
            void activate();
          },
          style: {
            display: 'block',
            width: '100%',
            textAlign: 'left',
            padding: '6px 10px',
            background: 'transparent',
            border: 0,
            color: 'inherit',
            font: 'inherit',
            cursor: 'pointer',
          },
        },
        label,
      );
    }

    return {
      // sessions = 客户端会话服务，提供 refresh()（重新拉取会话列表基线）
      inject: ['slots', 'sessions'],
      apply(ctx) {
        try {
          sessionsService = ctx.sessions ?? (typeof ctx.get === 'function' ? ctx.get('sessions') : null) ?? null;
        } catch {
          sessionsService = null; // 拿不到就退化成"需要手动刷新页面"
        }
        ctx.slots.inject('sidebar.workspaces.session.menu.item', () =>
          ctx.slots.register(
            {
              name: 'sidebar.workspaces.session.menu.item',
              id: 'session-move-out',
              // 外部行按 order 升序、统一排在菜单 footer（内置 Archive）之前；
              // order 只决定外部行之间的先后。
              order: 500,
            },
            MoveOutMenuItem,
          ),
        );
      },
    };
  },
});
