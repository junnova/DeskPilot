import React, { useEffect, useRef } from 'react';

export const ExitConfirmation: React.FC<{
  onCancel: () => void;
  onConfirm: () => void;
}> = ({ onCancel, onConfirm }) => {
  const dialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = dialogRef.current;
    const previousFocus = document.activeElement;
    dialog?.showModal();
    return () => {
      dialog?.close();
      if (previousFocus instanceof HTMLElement) previousFocus.focus();
    };
  }, []);
  return (
    <dialog ref={dialogRef} className="exit-confirmation"
      aria-labelledby="exit-confirmation-title" aria-describedby="exit-confirmation-description"
      onCancel={(event) => { event.preventDefault(); onCancel(); }}>
      <h3 id="exit-confirmation-title">退出当前连接？</h3>
      <p id="exit-confirmation-description">退出后返回配对页，电脑端的任务会继续运行。</p>
      <div className="exit-confirmation-actions">
        <button type="button" className="btn-secondary" autoFocus onClick={onCancel}>取消</button>
        <button type="button" className="btn-decline" onClick={onConfirm}>确认退出</button>
      </div>
    </dialog>
  );
};
