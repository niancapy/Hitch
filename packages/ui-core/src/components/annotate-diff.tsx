import { Fragment, useRef, useState } from "react";
import type { DiffFile, DiffLine, DiffReviewAnnotation, DiffSide, ReviewBatchSubmission } from "@hitch/protocol";
import {
  IconCheck, IconFileCode, IconFileImage, IconPencil, IconRefresh, IconSend, IconTrash,
} from "../icons";
import { Button, Textarea } from "../primitives";

export type ReviewDraft = {
  annotations: DiffReviewAnnotation[];
  summary: string;
  editing?: number;
};

type Props = {
  files: DiffFile[];
  target: Omit<ReviewBatchSubmission, "annotations">;
  draft: ReviewDraft;
  onDraft: (draft: ReviewDraft) => void;
  onRefresh: () => void;
  onSubmitReviewBatch: (submission: ReviewBatchSubmission) => void;
  busy?: boolean;
  initialPath?: string;
  submitLabel?: string;
  readOnly?: boolean;
};

function lineLabel(note: DiffReviewAnnotation) {
  const range = note.start_line === note.end_line ? note.start_line : note.start_line + "–" + note.end_line;
  return note.path + " · " + (note.side === "new" ? "新" : "旧") + " " + range;
}

function filePath(file: DiffFile) {
  return file.new_path ?? file.old_path!;
}

function countDiffStats(file: DiffFile) {
  let additions = 0;
  let deletions = 0;
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.kind === "addition") additions++;
      else if (line.kind === "deletion") deletions++;
    }
  }
  return { additions, deletions };
}

function LineContent({ line }: { line: DiffLine }) {
  return <>
    <span>{line.old_line}</span><span>{line.new_line}</span>
    <b>{line.kind === "addition" ? "+" : line.kind === "deletion" ? "−" : " "}</b>
    <code>{line.content}</code>
  </>;
}

export function ComparisonDiff({ files, onRefresh }: Pick<Props, "files" | "onRefresh">) {
  const totals = files.reduce(
    (acc, file) => {
      const s = countDiffStats(file);
      return { additions: acc.additions + s.additions, deletions: acc.deletions + s.deletions };
    },
    { additions: 0, deletions: 0 },
  );
  return <div className="diff-source">
    <div className="row diff-comparison-bar">
      <strong className="grow tabular">文件 · {files.length}</strong>
      {(totals.additions > 0 || totals.deletions > 0) && (
        <span className="diff-stat tabular">
          <span className="diff-stat-add">+{totals.additions}</span>
          <span className="diff-stat-del">−{totals.deletions}</span>
        </span>
      )}
      <Button onClick={onRefresh} aria-label="刷新变更"><IconRefresh size={14} /></Button>
    </div>
    {!files.length && <p className="meta">暂无工作区变更</p>}
    {files.map(file => {
      const stats = countDiffStats(file);
      return <details key={filePath(file)} open>
        <summary className="diff-file-summary">
          <span className="grow">
            {file.old_path && file.new_path && file.old_path !== file.new_path && file.old_path + " → "}{filePath(file)}
          </span>
          {!file.binary && (stats.additions > 0 || stats.deletions > 0) && (
            <span className="diff-stat tabular">
              {stats.additions > 0 && <span className="diff-stat-add">+{stats.additions}</span>}
              {stats.deletions > 0 && <span className="diff-stat-del">−{stats.deletions}</span>}
            </span>
          )}
        </summary>
        {file.binary ? <p className="meta">二进制文件</p> : !file.hunks.length && <p className="meta">没有文本变更</p>}
        {file.hunks.map(hunk => <div key={hunk.header}>
          <div className="diff-header">{hunk.header}</div>
          {hunk.lines.map(line => <div key={line.old_line + "/" + line.new_line} className={"diff-line " + line.kind}>
            <LineContent line={line} />
          </div>)}
        </div>)}
      </details>;
    })}
  </div>;
}

function FileTree({ files, selected, busy, onSelect }: {
  files: DiffFile[];
  selected?: DiffFile;
  busy?: boolean;
  onSelect: (file: DiffFile) => void;
}) {
  const folders = new Map<string, DiffFile[]>();
  for (const file of files) {
    const path = filePath(file);
    const folder = path.slice(0, path.lastIndexOf("/") + 1);
    if (!folders.has(folder)) folders.set(folder, []);
    folders.get(folder)!.push(file);
  }
  return Array.from(folders, ([folder, entries]) => {
    const buttons = entries.map(item => {
      const path = filePath(item);
      return <Button key={path} aria-pressed={item === selected} aria-label={path}
        title={path} onClick={() => onSelect(item)} disabled={busy}>
        {item.binary ? <IconFileImage size={14} /> : <IconFileCode size={14} />}
        <span className="truncate">{path.slice(folder.length)}</span>
      </Button>;
    });
    return folder ? <details open key={folder}><summary>{folder}</summary>{buttons}</details> : buttons;
  });
}

function numberOn(line: DiffLine, side: DiffSide) {
  return side === "old" ? line.old_line : line.new_line;
}

function includesLine(note: DiffReviewAnnotation, line: DiffLine) {
  const number = numberOn(line, note.side);
  return number !== null && number >= note.start_line && number <= note.end_line;
}

function matches(file: DiffFile, note: DiffReviewAnnotation) {
  return (note.side === "old" ? file.old_path : file.new_path) === note.path;
}

export function AnnotateDiffView({ files, target, draft, onDraft, onRefresh, onSubmitReviewBatch, busy,
  initialPath, submitLabel = "发送批注打回", readOnly }: Props) {
  const { annotations, editing, summary } = draft;
  const [path, setPath] = useState(initialPath);
  const [selection, setSelection] = useState<DiffReviewAnnotation>();
  const [drag, setDrag] = useState<DiffReviewAnnotation>();
  const [warning, setWarning] = useState("");
  const anchor = useRef<DiffLine | null>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const note = editing === undefined ? selection : annotations[editing];
  const file = note ? files.find(f => matches(f, note))
    : path ? files.find(f => filePath(f) === path || f.old_path === path) : files[0];
  const highlight = drag ?? note;
  const notes = file ? annotations.filter(item => matches(file, item)) : [];
  const hasLine = note && file?.hunks.some(h => h.lines.some(line => numberOn(line, note.side) === note.end_line));
  const fileStats = file ? countDiffStats(file) : { additions: 0, deletions: 0 };

  function range(first: DiffLine, last: DiffLine): DiffReviewAnnotation | undefined {
    const side = first.new_line === null || last.new_line === null ? "old" : "new";
    const start = numberOn(first, side);
    const end = numberOn(last, side);
    if (start === null || end === null) return;
    return {
      path: side === "old" ? file!.old_path! : file!.new_path!, side,
      start_line: Math.min(start, end), end_line: Math.max(start, end), body_md: "",
    };
  }

  function select(first: DiffLine, last: DiffLine, resize = false) {
    anchor.current = first;
    const next = range(first, last);
    setDrag(undefined);
    if (!next) {
      setWarning("新增行与删除行属于不同版本，请分开批注。");
      return;
    }
    setWarning("");
    setPath(filePath(file!));
    if (editing !== undefined && resize) {
      const updated = [...annotations];
      updated[editing] = { ...next, body_md: note!.body_md };
      onDraft({ ...draft, annotations: updated });
    } else {
      setSelection(next);
      if (editing !== undefined) onDraft({ ...draft, editing: undefined });
    }
  }

  function openFile(next?: DiffFile, index?: number) {
    anchor.current = null;
    setWarning("");
    setSelection(undefined);
    setPath(next && filePath(next));
    onDraft({ ...draft, editing: index });
    if (index !== undefined) requestAnimationFrame(() => {
      editor.current?.focus();
      editor.current?.scrollIntoView?.({ block: "nearest" });
    });
  }

  function remove(index: number) {
    setSelection(undefined);
    anchor.current = null;
    onDraft({ summary, annotations: annotations.filter((_, i) => i !== index) });
  }

  function update(body_md: string) {
    const index = editing ?? annotations.length;
    const updated = [...annotations];
    updated[index] = { ...note!, body_md };
    setSelection(undefined);
    onDraft({ summary, annotations: updated, editing: index });
  }

  function send() {
    const batch = [...annotations];
    // The wire format carries Markdown only on individual annotations.
    if (summary.trim()) batch[0] = { ...batch[0]!, body_md: batch[0]!.body_md + "\n\n总评：" + summary };
    onSubmitReviewBatch({ ...target, annotations: batch });
  }

  const input = note && <div className="diff-editor">
    <div className="row">
      <strong className="grow tabular">{lineLabel(note)}</strong>
      <Button className="subtle-outline" onClick={() => openFile(file)} disabled={busy}>
        <IconCheck size={13} />完成批注
      </Button>
    </div>
    <Textarea ref={editor} aria-label="行批注" placeholder="需要 Worker 修改什么？" rows={2}
      value={note.body_md} disabled={busy} onChange={event => update(event.target.value)} />
  </div>;

  return <section className="annotate" aria-label="工作区变更">
    <div className="review-grid">
      <nav className="diff-files" aria-label="变更文件">
        <div className="row">
          <strong className="grow tabular">文件 · {files.length}</strong>
          <Button disabled={busy} onClick={onRefresh} title="Refresh Diff">
            <IconRefresh size={14} />刷新变更
          </Button>
        </div>
        <FileTree files={files} selected={file} busy={busy} onSelect={openFile} />
      </nav>
      <div className="diff-source" key={file && filePath(file)}>
        {!files.length && <p className="meta">暂无工作区变更</p>}
        {path && !note && !file && !!files.length && <p className="meta">当前变更中找不到 {path}</p>}
        {file && <>
          <div className="diff-heading">
            <div className="row flex-wrap">
              <strong>{file.old_path && file.new_path && file.old_path !== file.new_path && file.old_path + " → "}{filePath(file)}</strong>
              {!file.binary && (fileStats.additions > 0 || fileStats.deletions > 0) && (
                <span className="diff-stat tabular">
                  {fileStats.additions > 0 && <span className="diff-stat-add">+{fileStats.additions}</span>}
                  {fileStats.deletions > 0 && <span className="diff-stat-del">−{fileStats.deletions}</span>}
                </span>
              )}
            </div>
            {!file.binary && file.hunks.length > 0 && <span className="meta">点击行批注，按 Shift 或拖动多选</span>}
          </div>
          {file.binary ? <p className="meta">二进制文件，无法逐行批注</p> :
            !file.hunks.length && <p className="meta">没有文本变更</p>}
          {warning && <div role="alert">{warning}</div>}
          {file.hunks.map(hunk => <div key={hunk.header} onMouseLeave={() => setDrag(undefined)}>
            <div className="diff-header">{hunk.header}</div>
            {hunk.lines.map(line => {
              const selected = highlight && includesLine(highlight, line);
              const marked = notes.some(item => includesLine(item, line));
              return <Fragment key={line.old_line + "/" + line.new_line}>
                <button type="button" className={"diff-line " + line.kind} disabled={busy}
                  aria-pressed={!!selected} data-marked={marked}
                  onMouseDown={event => {
                    if (!event.shiftKey && event.button === 0) anchor.current = line;
                  }}
                  onMouseEnter={event => {
                    if (event.buttons === 1 && anchor.current) setDrag(range(anchor.current, line));
                  }}
                  onMouseUp={event => {
                    if (event.button === 0 && !event.shiftKey && anchor.current && anchor.current !== line) {
                      select(anchor.current, line);
                    }
                  }}
                  onClick={event => {
                    if (event.shiftKey && anchor.current) select(anchor.current, line, true);
                    else select(line, line);
                  }}>
                  <LineContent line={line} />
                </button>
                {note && numberOn(line, note.side) === note.end_line && input}
              </Fragment>;
            })}
          </div>)}
        </>}
        {note && !hasLine && <>
          <p className="meta">当前变更中找不到此行，请核对批注。</p>
          {input}
        </>}
      </div>
      <aside className="diff-review">
        <strong className="tabular" aria-live="polite">待发批注 · {annotations.length}</strong>
        {annotations.map((item, index) => {
          const edit = () => openFile(files.find(f => matches(f, item)), index);
          return <div className="row diff-preview" key={index}>
            <Button className="grow" onClick={edit} disabled={busy}>
              <span className="meta tabular">{lineLabel(item)}</span>
              <span>{item.body_md || "请填写批注"}</span>
            </Button>
            <Button aria-label={"编辑批注 " + (index + 1)} disabled={busy} onClick={edit}><IconPencil size={13.5} /></Button>
            <Button aria-label={"删除批注 " + (index + 1)} disabled={busy} onClick={() => remove(index)}><IconTrash size={13.5} /></Button>
          </div>;
        })}
        <Textarea aria-label="总评" placeholder="总评（可选）" rows={3} disabled={busy}
          value={summary} onChange={event => onDraft({ ...draft, summary: event.target.value })} />
        <Button className="primary" onClick={send} title="Send Review Batch"
          disabled={busy || readOnly || !annotations.length || annotations.some(item => !item.body_md.trim())}>
          <IconSend size={14} />{submitLabel}
        </Button>
      </aside>
    </div>
  </section>;
}
