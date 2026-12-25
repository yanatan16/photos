import { useState } from 'react';
import { nameOfSlug } from './albums.js';
import { Card, Cards } from './Cards';
import { Button, Problems, ServerText } from './Controls';
import { admin } from './useAdmin';

const Command = ({ command }) => {
  const [isCopied, setIsCopied] = useState(false);
  const copy = () => navigator.clipboard.writeText(command).then(() => setIsCopied(true), () => {});
  return (
    <p className="command">
      <code>{command}</code>
      <Button onClick={copy}>{isCopied ? 'Copied' : 'Copy'}</Button>
    </p>
  );
};

const Banner = ({ title, children, action }) => (
  <Card className="is-problem">
    <h2>{title}</h2>
    {children}
    {action && <div className="card-actions">{action}</div>}
  </Card>
);

const Stopped = () => (
  <Banner title="The admin has stopped">
    <p>
      To carry on, run <code>npm run admin</code> again in the terminal. This page reconnects by itself, and offers
      any photos that had not finished uploading.
    </p>
  </Banner>
);

const SignIn = ({ signIn, isBusy, isPublishHeldUp }) => (
  <Banner
    title="Sign in to AWS again"
    action={<Button kind="is-main" isBusy={isBusy} onClick={admin.trySignIn}>{isBusy ? 'Trying…' : 'Try again'}</Button>}
  >
    <ServerText>{signIn.message}</ServerText>
    {signIn.command && <Command command={signIn.command} />}
    {isPublishHeldUp && <p>Your last changes are saved, and go live once you have signed in.</p>}
  </Banner>
);

const UnfinishedRename = ({ rename: { from, to }, isBusy, onFinish }) => (
  <Banner
    title={`Renaming ${nameOfSlug(from)} to ${nameOfSlug(to)} did not finish`}
    action={<Button kind="is-main" isBusy={isBusy} onClick={onFinish}>{isBusy ? 'Finishing…' : 'Finish rename'}</Button>}
  >
    <p>Its photos may be under either name. Neither album can be changed until the rename is finished.</p>
  </Banner>
);

const Banners = ({ state, onFinishRename }) => {
  const { isStopped, signIn, problem, status, busy } = state;
  // Nothing else can be put right until it runs again.
  if (isStopped) return <Stopped />;
  const publish = status?.publish;
  const isPublishFailed = publish?.state === 'failed';
  return (
    <>
      {signIn && (
        <SignIn signIn={signIn} isBusy={busy.has('sign-in')} isPublishHeldUp={isPublishFailed && publish.code === 'sign-in'} />
      )}
      {problem && (
        <Banner
          title="The admin could not read the albums"
          action={<Button kind="is-main" onClick={() => { admin.reload(); admin.refreshStatus(); }}>Try again</Button>}
        >
          <ServerText>{problem.text}</ServerText>
        </Banner>
      )}
      {status?.unfinishedRename && (
        <UnfinishedRename rename={status.unfinishedRename} isBusy={busy.has('finish-rename')} onFinish={onFinishRename} />
      )}
      {isPublishFailed && !(signIn && publish.code === 'sign-in') && (
        <Banner
          title="The albums were not published"
          action={<Button kind="is-main" isBusy={busy.has('publish')} onClick={admin.publish}>Publish again</Button>}
        >
          <ServerText>{publish.message}</ServerText>
        </Banner>
      )}
    </>
  );
};

const Notice = ({ notice, busy }) => {
  const { id, title, text, album, problems, unfinishedDelete } = notice;
  const isDeleting = busy.has(`album:${unfinishedDelete}`);
  return (
    <Banner
      title={album ? `${title} to ${nameOfSlug(album)}` : title}
      action={(
        <>
          {unfinishedDelete && (
            <Button kind="is-main" isBusy={isDeleting} onClick={() => admin.finishDelete(notice)}>
              {isDeleting ? 'Deleting…' : 'Delete again'}
            </Button>
          )}
          <Button onClick={() => admin.dismiss(id)}>Dismiss</Button>
        </>
      )}
    >
      {text && <ServerText>{text}</ServerText>}
      {problems && <Problems problems={problems} />}
    </Banner>
  );
};

// Stays in view, as what went wrong may be far down a long album.
const Notices = ({ state, onFinishRename }) => (
  <Cards className="is-sticky" aria-live="polite">
    <Banners state={state} onFinishRename={onFinishRename} />
    {state.notices.map(notice => <Notice key={notice.id} notice={notice} busy={state.busy} />)}
  </Cards>
);

export default Notices;
