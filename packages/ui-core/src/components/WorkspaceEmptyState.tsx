import type { WelcomeOnboarding } from "../Composer";
import {
  HitchLogo,
  IconAdapterMark,
  IconCheck,
  IconSettings,
  IconSparkles,
} from "../icons";
import { Button } from "../primitives";
import { workspaceCreateGroups, type WorkspaceCreateProps, type WorkspaceRecentThreadOption } from "./WorkspaceTabBar";

export type WorkspaceEmptyStateProps = WorkspaceCreateProps & {
  workspaceName: string;
  isHome?: boolean;
  deviceName?: string;
  workspacePath?: string;
  recentThreads?: readonly WorkspaceRecentThreadOption[];
  onboarding?: WelcomeOnboarding;
  onOpenRecentThread?: (threadId: string) => void;
};

export function WorkspaceEmptyState({
  workspaceName,
  isHome = false,
  deviceName,
  workspacePath,
  recentThreads = [],
  onboarding,
  onOpenRecentThread,
  ...createProps
}: WorkspaceEmptyStateProps) {
  return (
    <section className="ws-empty-state" aria-label={`工作区 ${workspaceName} 空态`}>
      <div className="ws-empty-header">
        <HitchLogo className="ws-empty-icon" />
        <h2 className="ws-empty-title">{workspaceName}</h2>
        <div className="ws-empty-meta">
          {deviceName && <span>{deviceName}</span>}
          {workspacePath ? (
            <span className="ws-empty-path" title={workspacePath}>
              {workspacePath}
            </span>
          ) : isHome ? (
            <span>无需绑定目录即可开始</span>
          ) : null}
        </div>
      </div>

      {onboarding && (
        <div className="welcome-onboarding" role="region" aria-label="引擎就绪引导">
          <div className="welcome-onboarding-head">
            <span className="welcome-action-icon" aria-hidden="true">
              <IconSparkles size={15} />
            </span>
            <div className="welcome-onboarding-copy">
              <strong className="welcome-onboarding-title">
                {onboarding.detectedLabels.length > 0
                  ? "一步就绪 · 检测到本机可用引擎"
                  : onboarding.probing
                    ? "一步就绪 · 正在探测本机引擎"
                    : "一步就绪 · 启用首个引擎"}
              </strong>
              <p className="welcome-onboarding-desc">
                {onboarding.detectedLabels.length > 0
                  ? `已在本机检测到 ${onboarding.detectedLabels.join("、")}，一键启用即可开始对话。`
                  : onboarding.probing
                    ? "正在只读检查本机已安装的引擎与环境，请稍候…"
                    : "当前设备尚未启用引擎，前往设备设置可查看安装与登录指引并开启引擎。"}
              </p>
            </div>
          </div>
          <div className="welcome-onboarding-actions">
            {onboarding.detectedLabels.length > 0 && onboarding.onEnableDetected ? (
              <>
                <Button
                  className="primary"
                  disabled={onboarding.busy}
                  onClick={onboarding.onEnableDetected}
                >
                  <IconCheck size={14} />
                  <span>一键启用检测到的引擎</span>
                </Button>
                <Button
                  className="subtle-outline"
                  disabled={onboarding.busy}
                  onClick={onboarding.onOpenSettings}
                >
                  <IconSettings size={14} />
                  <span>前往设备设置</span>
                </Button>
              </>
            ) : (
              <>
                <Button
                  className="primary"
                  disabled={onboarding.busy}
                  onClick={onboarding.onOpenSettings}
                >
                  <IconSettings size={14} />
                  <span>前往设备设置查看安装指引</span>
                </Button>
                {onboarding.onRetryProbe && !onboarding.probing && (
                  <Button
                    className="subtle-outline"
                    disabled={onboarding.busy}
                    onClick={onboarding.onRetryProbe}
                  >
                    <span>重新探测</span>
                  </Button>
                )}
              </>
            )}
          </div>
        </div>
      )}

      <div className="ws-empty-actions">
        {workspaceCreateGroups(createProps).map(({ label, items }) => (
          <div role="group" aria-label={label} key={label}>
            <div className="ws-empty-recent-title">{label}</div>
            {items.map(item => (
              <Button key={item.id} disabled={item.disabled} onClick={item.onSelect}>
                {item.icon}<span className="truncate">{item.label}</span>
              </Button>
            ))}
          </div>
        ))}
      </div>

      {createProps.engineHint && <p role="status">{createProps.engineHint}</p>}
      {createProps.onRetryEngines && <Button onClick={createProps.onRetryEngines}>重试加载引擎</Button>}

      {recentThreads.length > 0 && onOpenRecentThread && (
        <div className="ws-empty-recent" role="group" aria-label="最近对话">
          <div className="ws-empty-recent-title">最近对话</div>
          {recentThreads.slice(0, 5).map(item => (
            <button
              key={item.threadId}
              type="button"
              className="ws-empty-recent-item"
              disabled={createProps.busy}
              onClick={() => onOpenRecentThread(item.threadId)}
            >
              <IconAdapterMark slot={item.adapterSlot} size={14} />
              <span className="truncate">{item.title}</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
