import { useEffect, useId, useRef, useState } from "react";

export type ModalState =
  | {
      kind: "confirm";
      title: string;
      message: string;
      danger?: boolean;
      okText?: string;
      onOk: () => void;
    }
  | {
      kind: "prompt";
      title: string;
      label?: string;
      placeholder?: string;
      initial?: string;
      multiline?: boolean;
      /** 可输入下拉候选（datalist）：可匹配已有项，也可输入新值 */
      options?: string[];
      okText?: string;
      onOk: (value: string) => void;
    }
  | {
      kind: "select";
      title: string;
      hint?: string;
      items: { id: string; label: string; hint?: string; current?: boolean }[];
      onSelect: (id: string) => void;
    };

interface Props {
  modal: ModalState;
  onClose: () => void;
}

export default function Modal({ modal, onClose }: Props) {
  const [value, setValue] = useState(modal.kind === "prompt" ? (modal.initial ?? "") : "");
  const inputRef = useRef<HTMLInputElement | HTMLTextAreaElement>(null);
  const listId = useId();

  useEffect(() => {
    inputRef.current?.focus();
    if (inputRef.current) {
      const el = inputRef.current as HTMLInputElement;
      el.select?.();
    }
  }, []);

  // Esc 关闭弹窗（与右键菜单的 Esc 习惯一致）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const close = () => onClose();

  const runOk = () => {
    if (modal.kind === "prompt") {
      if (modal.onOk) modal.onOk(value);
    }
    close();
  };

  return (
    <div className="modal-mask" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div
        className={`modal ${modal.kind === "confirm" && modal.danger ? "modal-danger" : ""}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-title">{modal.title}</div>

        {modal.kind === "confirm" && (
          <>
            <div className="modal-body">{modal.message}</div>
            <div className="modal-actions">
              <button className="btn small" onClick={close}>
                取消
              </button>
              <button
                className={`btn small ${modal.danger ? "danger" : "primary"}`}
                onClick={() => {
                  // 先关闭当前弹窗，再执行确认回调（回调内可能打开新弹窗）
                  close();
                  modal.onOk();
                }}
                autoFocus
              >
                {modal.okText ?? "确定"}
              </button>
            </div>
          </>
        )}

        {modal.kind === "prompt" && (
          <>
            {modal.label && <div className="modal-label">{modal.label}</div>}
            {modal.multiline ? (
              <textarea
                ref={inputRef as React.RefObject<HTMLTextAreaElement>}
                className="modal-input modal-textarea"
                value={value}
                placeholder={modal.placeholder ?? ""}
                spellCheck={false}
                onChange={(e) => setValue(e.target.value)}
                rows={4}
              />
            ) : (
              <>
                <input
                  ref={inputRef as React.RefObject<HTMLInputElement>}
                  className="modal-input"
                  value={value}
                  placeholder={modal.placeholder ?? ""}
                  spellCheck={false}
                  list={modal.options && modal.options.length > 0 ? listId : undefined}
                  onChange={(e) => setValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") runOk();
                  }}
                />
                {modal.options && modal.options.length > 0 && (
                  <datalist id={listId}>
                    {modal.options.map((o) => (
                      <option key={o} value={o} />
                    ))}
                  </datalist>
                )}
              </>
            )}
            <div className="modal-actions">
              <button className="btn small" onClick={close}>
                取消
              </button>
              <button
                className="btn small primary"
                onClick={runOk}
                disabled={!value.trim()}
              >
                {modal.okText ?? "确定"}
              </button>
            </div>
          </>
        )}

        {modal.kind === "select" && (
          <>
            {modal.hint && <div className="modal-label">{modal.hint}</div>}
            <div className="modal-list">
              {modal.items.map((it) => (
                <button
                  key={it.id}
                  className={`modal-list-item ${it.current ? "current" : ""}`}
                  onClick={() => {
                    // 先关闭当前弹窗，再执行选择回调（回调内可能打开新弹窗）
                    close();
                    modal.onSelect(it.id);
                  }}
                >
                  <span className="modal-list-label">{it.label}</span>
                  {it.hint && <span className="modal-list-hint">{it.hint}</span>}
                  {it.current && <span className="modal-list-cur">当前</span>}
                </button>
              ))}
            </div>
            <div className="modal-actions">
              <button className="btn small" onClick={close}>
                取消
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
