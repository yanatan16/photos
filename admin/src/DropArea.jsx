import { useRef, useState } from 'react';
import { SUPPORTED_EXTENSIONS } from '../../scripts/photoTypes.js';
import { Button } from './Controls';
import { readDropped } from './droppedFiles.js';
import { admin } from './useAdmin';

const ACCEPT = [...SUPPORTED_EXTENSIONS].join(',');

const DropArea = ({ album, blockedText }) => {
  const [isOver, setIsOver] = useState(false);
  const input = useRef(null);
  const isBlocked = Boolean(blockedText);

  const onDragOver = (event) => {
    if (isBlocked) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    setIsOver(true);
  };

  // Handed over before a folder has been read, which may take a while: the store
  // keeps any other drop out from now on, and says so.
  const onDrop = (event) => {
    setIsOver(false);
    event.preventDefault();
    admin.dropFiles({ album, dropped: readDropped(event.dataTransfer) });
  };

  const onChoose = (event) => {
    const files = [...event.target.files];
    // So that choosing the same files again counts as a change.
    event.target.value = '';
    if (files.length > 0) admin.dropFiles({ album, dropped: { files } });
  };

  return (
    <div
      className={`drop-area ${isOver ? 'is-over' : ''}`}
      onDragOver={onDragOver}
      onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setIsOver(false); }}
      onDrop={onDrop}
    >
      <p>{blockedText ?? 'Drop photos or a folder here'}</p>
      <Button disabled={isBlocked} onClick={() => input.current.click()}>Choose files</Button>
      <input ref={input} type="file" multiple hidden accept={ACCEPT} onChange={onChoose} />
    </div>
  );
};

export default DropArea;
