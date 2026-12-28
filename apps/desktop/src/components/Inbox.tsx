// Status bar (or title bar): "Needs you", everything across sessions waiting on the person. Simple choices are answered in place;
// anything else opens the session at the request. The count also goes to the Dock badge (macOS)
import { invoke } from "@tauri-apps/api/core";
import { CircleX, Columns2, Inbox as InboxIcon, MessageCircleQuestionMark, Network, Shield } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { POPOVER_FIT, Popover, PopoverContent, PopoverList, PopoverTrigger } from "@/components/ui/popover";
import { useT } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import { age } from "@/lib/format";
import { cn } from "@/lib/utils";
import {
  allowAll,
  allowAllKinds,
  allowAllTargets,
  allowOnce,
  dismissCheck,
  dismissTask,
  groupInbox,
  inboxCount,
  permissionText,
  setInboxOpen,
  simpleWorkflowQuestion,
  singleChoice,
  useInboxItems,
  useInboxUi,
  type AllowTarget,
  type InboxGroup,
  type InboxItem,
} from "@/state/inbox";
import { useStore } from "@/state/store";
import { StatusIcon } from "./icons";
import { TOOL_KIND_KEY } from "./pane/WorkflowCard";

const ROW = "[data-inbox-row]";

/** Open what an item is about: the session at its request, or the comparison for a failed check */
function openItem(item: InboxItem) {
  const s = useStore.getState();
  setInboxOpen(false);
  if (item.kind === "checkFailed" && item.group?.kind === "comparison") return s.openCompare(item.group.id, item.sessionId);
  if (item.kind === "error") s.markNotificationsRead([{ kind: "attention", sessionId: item.sessionId, status: "error", at: item.at }]);
  void s.switchToSession(item.sessionId);
  // What an Ultra Workflow needs is answered in its own tab
  const ultra = "workflowId" in item ? s.workflows[item.workflowId] : undefined;
  if (ultra?.ultra) return s.openUltra(ultra.session_id, ultra.id);
  // A failed workflow shows why in its side panel
  if (item.kind === "workflowFailed") s.openSidePanel(item.sessionId, { tab: "workflow", workflowId: item.workflowId, sessionId: null });
}

/** Arrow keys move between rows; Enter on a row opens it (the row is a button) */
function moveFocus(e: KeyboardEvent<HTMLDivElement>) {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
  const rows = [...e.currentTarget.querySelectorAll<HTMLElement>(ROW)];
  if (!rows.length) return;
  e.preventDefault();
  const at = rows.findIndex((r) => r === document.activeElement || r.contains(document.activeElement));
  const next =
    e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1 : e.key === "ArrowDown" ? Math.min(at + 1, rows.length - 1) : Math.max(at < 0 ? 0 : at - 1, 0);
  rows[next].focus();
}

export function Inbox({ bar = false }: { bar?: boolean }) {
  const t = useT();
  const items = useInboxItems();
  const open = useInboxUi((s) => s.open);
  const count = inboxCount(items);
  // The Dock shows the same number; finishing a turn never adds to it
  useEffect(() => {
    if (inTauri) void invoke("set_attention_badge", { count }).catch(() => {});
  }, [count]);
  // The last item answered: the list closes itself (opened while empty, it stays to say so)
  const before = useRef(count);
  useEffect(() => {
    if (before.current > 0 && count === 0) setInboxOpen(false);
    before.current = count;
  }, [count]);
  const label = count ? t("notifications.inboxLabel", { count }) : t("notifications.inboxTitle");

  return (
    <Popover open={open} onOpenChange={setInboxOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={label}
          title={label}
          className={cn(
            "flex items-center justify-center gap-1 rounded-md px-1.5 text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent",
            bar ? "h-5 min-w-6" : "h-7 min-w-7",
          )}
        >
          <InboxIcon className={bar ? "size-3.5" : "size-4"} aria-hidden />
          {count > 0 && <span className="font-mono text-xs text-permission tabular">{count}</span>}
        </button>
      </PopoverTrigger>
      <PopoverContent
        inset="compact"
        align="end"
        sideOffset={6}
        className={cn(POPOVER_FIT, "z-[58] max-h-[min(28rem,var(--radix-popover-content-available-height))] w-96 gap-1")}
        onOpenAutoFocus={(e) => {
          const first = (e.currentTarget as HTMLElement | null)?.querySelector<HTMLElement>(ROW);
          if (first) {
            e.preventDefault();
            first.focus();
          }
        }}
        onKeyDown={moveFocus}
      >
        <div className="shrink-0 px-2 pt-1 pb-0.5 text-xs font-medium text-muted-foreground">{t("notifications.inboxTitle")}</div>
        {count === 0 && <p className="px-2 pb-2 text-xs text-muted-foreground">{t("notifications.inboxEmpty")}</p>}
        <PopoverList className="flex flex-col gap-1">
          <InboxList items={items} />
        </PopoverList>
      </PopoverContent>
    </Popover>
  );
}

function InboxList({ items }: { items: InboxItem[] }) {
  const groups = groupInbox(items);
  return (
    <>
      {groups.map((g) => (
        <GroupSection key={g.key} group={g} />
      ))}
    </>
  );
}

function GroupSection({ group }: { group: InboxGroup }) {
  const t = useT();
  const [confirm, setConfirm] = useState<string | null>(null);
  const kinds = allowAllKinds(group);
  const targets = confirm ? allowAllTargets(group, confirm) : [];
  return (
    <section className="flex flex-col gap-0.5 border-t pt-1 first-of-type:border-t-0">
      {group.ref && <GroupHeading group={group} />}
      {kinds.length > 0 && !targets.length && (
        <div className="flex flex-wrap gap-1 px-2 pb-0.5">
          {kinds.map((k) => (
            <button
              key={k.toolKind}
              type="button"
              onClick={() => setConfirm(k.toolKind)}
              className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <Shield className="size-3.5" aria-hidden />
              {t("notifications.inboxAllowAll", { kind: t(TOOL_KIND_KEY[k.toolKind] ?? "subagent.wfKindOther") })}
              <span className="font-mono tabular">{k.count}</span>
            </button>
          ))}
        </div>
      )}
      {confirm && targets.length > 0 ? (
        <AllowAllConfirm
          targets={targets}
          titleOf={(id) => useStore.getState().records[id]?.title ?? t("store.fallbackTitle")}
          onConfirm={() => {
            const respond = useStore.getState().respondPermission;
            void allowAll(targets, respond);
            setConfirm(null);
          }}
          onCancel={() => setConfirm(null)}
        />
      ) : (
        group.sessions.map((s) => <SessionSection key={s.sessionId} sessionId={s.sessionId} items={s.items} />)
      )}
    </section>
  );
}

function GroupHeading({ group }: { group: InboxGroup }) {
  const t = useT();
  const title = useStore((s) => {
    if (group.ref?.kind === "workflow") return s.workflows[group.ref.id]?.title ?? null;
    let first: { title: string; created_at: number } | null = null;
    for (const r of Object.values(s.records)) if (r.run_group === group.ref?.id && !r.trashed_at && (!first || r.created_at < first.created_at)) first = r;
    return first?.title ?? null;
  });
  const workflow = group.ref?.kind === "workflow";
  const Icon = workflow ? Network : Columns2;
  const kind = t(workflow ? "notifications.inboxWorkflow" : "notifications.inboxComparison");
  return (
    <div className="flex min-w-0 items-center gap-1.5 px-2 pt-0.5 text-xs text-muted-foreground">
      <Icon className="size-3.5 shrink-0" aria-label={kind} />
      <span className="truncate font-medium" title={title ?? kind}>
        {title ?? kind}
      </span>
    </div>
  );
}

function SessionSection({ sessionId, items }: { sessionId: string; items: InboxItem[] }) {
  const t = useT();
  const record = useStore((s) => s.records[sessionId]);
  return (
    <div className="flex flex-col">
      <div className="flex min-w-0 items-center gap-1.5 px-2 pt-0.5 text-xs text-muted-foreground">
        {record && <StatusIcon status={record.status} className="size-3 shrink-0" />}
        <span className="truncate">{record?.title ?? t("store.fallbackTitle")}</span>
      </div>
      {items.map((item) => (
        <ItemRow key={item.key} item={item} />
      ))}
    </div>
  );
}

/** One request: a row that opens it, and the choices it can be answered with in place */
function ItemRow({ item }: { item: InboxItem }) {
  const t = useT();
  const workflow = useStore((s) => ("workflowId" in item ? s.workflows[item.workflowId] : undefined));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = (action: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    action()
      .catch((e: unknown) => setError(String(e)))
      .finally(() => setBusy(false));
  };

  let icon: ReactNode;
  let text: string;
  let detail: string | undefined;
  let actions: ReactNode = null;
  switch (item.kind) {
    case "permission": {
      const p = item.permission;
      icon = <Shield className="mt-0.5 size-3.5 shrink-0 text-permission" aria-hidden />;
      text = permissionText(p) || t("permission.defaultTitle");
      detail = t("notifications.awaitingPermission");
      const once = allowOnce(p.options);
      const always = p.options.find((o) => o.kind === "allow_always");
      const reject = p.options.find((o) => o.kind.startsWith("reject"));
      const respond = (optionId: string) => run(() => useStore.getState().respondPermission(item.sessionId, p.permissionId, optionId));
      actions = (
        <>
          {once && <Choice onClick={() => respond(once.option_id)}>{t("permission.allowOnce")}</Choice>}
          {always && <Choice onClick={() => respond(always.option_id)}>{t("permission.allowAlways")}</Choice>}
          {reject && <Choice onClick={() => respond(reject.option_id)}>{t("permission.deny")}</Choice>}
        </>
      );
      break;
    }
    case "question": {
      icon = <MessageCircleQuestionMark className="mt-0.5 size-3.5 shrink-0 text-permission" aria-hidden />;
      text = item.form.message || t("permission.question");
      detail = t("notifications.awaitingAnswer");
      const single = singleChoice(item.form);
      if (single)
        actions = single.choices.map((c) => (
          <Choice
            key={c.const}
            title={c.description}
            onClick={() => run(() => api.answerForm(item.sessionId, item.form.id, { action: "accept", content: { [single.field]: c.const } }))}
          >
            {c.title || c.const}
          </Choice>
        ));
      break;
    }
    case "workflowApproval": {
      icon = <Network className="mt-0.5 size-3.5 shrink-0 text-permission" aria-hidden />;
      text = workflow ? t("subagent.wfAskTitle", { title: workflow.title }) : t("notifications.inboxWorkflowApproval");
      detail = t("notifications.inboxWorkflowApproval");
      // Allowed in place, its sessions get the access it asked for; choosing another opens the request
      if (workflow)
        actions = (
          <>
            <Choice onClick={() => run(() => api.approveWorkflow(workflow.id, workflow.governance.access))}>{t("subagent.wfAllow")}</Choice>
            <Choice onClick={() => run(() => api.denyWorkflow(workflow.id))}>{t("subagent.wfDeny")}</Choice>
          </>
        );
      break;
    }
    case "workflowQuestion": {
      icon = <Network className="mt-0.5 size-3.5 shrink-0 text-permission" aria-hidden />;
      text = item.question.question;
      detail = workflow ? t("subagent.wfQuestionFrom", { title: workflow.title }) : t("notifications.inboxWorkflowQuestion");
      if (simpleWorkflowQuestion(item.question))
        actions = item.question.options.map((o) => (
          <Choice key={o.label} title={o.description ?? undefined} onClick={() => run(() => api.answerWorkflow(item.workflowId, o.label))}>
            {o.label}
          </Choice>
        ));
      break;
    }
    case "taskFailed": {
      icon = <CircleX className="mt-0.5 size-3.5 shrink-0 text-error" aria-hidden />;
      text = t("notifications.inboxTaskFailed", { title: item.title });
      detail = item.error ?? undefined;
      const key = item.key;
      actions = <Choice onClick={() => dismissTask(key)}>{t("notifications.markRead")}</Choice>;
      break;
    }
    case "workflowFailed": {
      icon = <CircleX className="mt-0.5 size-3.5 shrink-0 text-error" aria-hidden />;
      text = workflow ? t("notifications.inboxWorkflowFailed", { title: workflow.title }) : t("subagent.wfStatusFailed");
      detail = item.error ?? undefined;
      const id = item.workflowId;
      actions = <Choice onClick={() => useStore.getState().dismissFailedWorkflow(id)}>{t("notifications.markRead")}</Choice>;
      break;
    }
    case "error": {
      icon = <StatusIcon status="error" className="mt-0.5 size-3.5 shrink-0" />;
      text = t("notifications.stoppedWithError");
      actions = (
        <Choice onClick={() => useStore.getState().markNotificationsRead([{ kind: "attention", sessionId: item.sessionId, status: "error", at: item.at }])}>
          {t("notifications.markRead")}
        </Choice>
      );
      break;
    }
    case "checkFailed": {
      icon = <CircleX className="mt-0.5 size-3.5 shrink-0 text-error" aria-hidden />;
      text = t("notifications.inboxCheckFailed");
      detail = item.commands.join("\n");
      const group = item.group?.id;
      if (group) actions = <Choice onClick={() => dismissCheck(group, item.sessionId, item.results)}>{t("notifications.markRead")}</Choice>;
      break;
    }
  }

  return (
    <div className="flex flex-col rounded-md focus-within:bg-accent/60 hover:bg-accent/60">
      <button
        type="button"
        data-inbox-row
        title={detail ? `${text}\n${detail}` : text}
        onClick={() => openItem(item)}
        className="flex min-w-0 items-start gap-2 rounded-md px-2 py-1 text-left focus-visible:outline focus-visible:outline-ring"
      >
        {icon}
        <span className="min-w-0 grow truncate">{text}</span>
        <span className="shrink-0 font-mono text-xs text-muted-foreground tabular">{age(item.at)}</span>
      </button>
      {actions && (
        <fieldset disabled={busy} className="flex flex-wrap gap-1 pb-1 pl-7.5">
          {actions}
        </fieldset>
      )}
      {error && <p className="m-0 px-2 pb-1 pl-7.5 text-xs wrap-anywhere text-error">{error}</p>}
    </div>
  );
}

function Choice({ children, onClick, title }: { children: ReactNode; onClick: () => void; title?: string }) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      className="max-w-full truncate rounded-md border px-2 py-0.5 text-xs hover:bg-accent disabled:opacity-50"
    >
      {children}
    </button>
  );
}

/** Before "Allow all": every request it will answer, by session, and the one button that does it */
export function AllowAllConfirm({
  targets,
  titleOf,
  onConfirm,
  onCancel,
}: {
  targets: AllowTarget[];
  titleOf: (sessionId: string) => string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  return (
    <div role="alertdialog" aria-label={t("notifications.inboxAllowAllConfirm", { count: targets.length })} className="flex flex-col gap-2 px-2 pb-1">
      <p className="m-0 text-xs text-muted-foreground">{t("notifications.inboxAllowAllConfirm", { count: targets.length })}</p>
      <ul className="m-0 flex max-h-40 list-none flex-col gap-1 overflow-y-auto p-0">
        {targets.map((target) => (
          <li key={`${target.sessionId}:${target.permission.permissionId}`} className="flex min-w-0 flex-col">
            <span className="truncate text-xs text-muted-foreground">{titleOf(target.sessionId)}</span>
            <span className="truncate font-mono text-xs" title={permissionText(target.permission)}>
              {permissionText(target.permission) || t("permission.defaultTitle")}
            </span>
          </li>
        ))}
      </ul>
      <div className="flex gap-1.5">
        <Button size="sm" className="h-7 px-2.5" onClick={onConfirm}>
          {t("notifications.inboxAllowAllGo", { count: targets.length })}
        </Button>
        <Button size="sm" variant="outline" className="h-7 px-2.5" onClick={onCancel}>
          {t("common.cancel")}
        </Button>
      </div>
    </div>
  );
}
