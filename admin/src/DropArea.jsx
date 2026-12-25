import { useRef, useState } from 'react';
import { Button } from './Controls';
import { readDropped } from './droppedFiles.js';
import { admin } from './useAdmin';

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

  const onDrop = async (event) => {
    setIsOver(false);
    if (isBlocked) return;
    event.preventDefault();
    const dropped = await readDropped(event.dataTransfer);
    admin.dropFiles({ album, ...dropped });
  };

  const onChoose = (event) => {
    const files = [...event.target.files];
    // So that choosing the same files again counts as a change.
    event.target.value = '';
    if (files.length > 0) admin.dropFiles({ album, files });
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
      <input ref={input} type="file" multiple hidden onChange={onChoose} />
    </div>
  );
};

export default DropArea;
