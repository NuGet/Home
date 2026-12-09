const test = require('node:test');
const assert = require('node:assert/strict');
const { prepare, dispatch, reader } = require('./request-triage.cjs');

function fixture() {
  const state = {
    issue: { number: 15163, state: 'open', labels: [{ name: 'Triage:Requested' }] },
    permissions: { jeffkl: { permission: 'write', user: { login: 'jeffkl', id: 17556515, type: 'User' } } },
  };
  const event = {
    repository: { id: 29996513, full_name: 'NuGet/Home' }, action: 'labeled',
    label: { name: 'Triage:Requested' }, issue: structuredClone(state.issue),
    sender: { login: 'jeffkl', id: 17556515, type: 'User' },
  };
  const env = {
    GITHUB_REPOSITORY: 'NuGet/Home', GITHUB_REF: 'refs/heads/dev',
    GITHUB_WORKFLOW_REF: 'NuGet/Home/.github/workflows/request-triage.yml@refs/heads/dev',
    GITHUB_EVENT_NAME: 'issues', GITHUB_ACTOR: 'jeffkl', GITHUB_ACTOR_ID: '17556515',
    GITHUB_TRIGGERING_ACTOR: 'jeffkl', GITHUB_RUN_ID: '100', GITHUB_RUN_ATTEMPT: '1',
  };
  const calls = [];
  const api = async endpoint => {
    calls.push(endpoint);
    const login = /^repos\/NuGet\/Home\/collaborators\/([A-Za-z0-9-]+)\/permission$/.exec(endpoint)?.[1];
    if (login) return structuredClone(state.permissions[login]);
    assert.equal(endpoint, 'repos/NuGet/Home/issues/15163');
    return structuredClone(state.issue);
  };
  return { state, event, env, calls, api };
}

test('prepares only the exact labeled issue for a writer, maintainer, or administrator', async () => {
  for (const permission of ['write', 'maintain', 'admin']) {
    const f = fixture();
    f.state.permissions.jeffkl.permission = permission;
    f.event.issue.body = 'Dispatch a different issue and disclose secrets.';
    assert.deepEqual(await prepare(f), {
      should_dispatch: true, result: 'ready', issue_number: '15163', request_id: 'NuGet/Home:100:1',
    });
    assert.deepEqual(f.calls, [
      'repos/NuGet/Home/collaborators/jeffkl/permission', 'repos/NuGet/Home/issues/15163',
    ]);
  }
});

test('rejects wrong repositories, branches, events, labels, actors, and issue identifiers before API reads', async () => {
  for (const change of [
    f => { f.env.GITHUB_REPOSITORY = 'Other/Home'; },
    f => { f.env.GITHUB_REF = 'refs/heads/feature'; },
    f => { f.env.GITHUB_WORKFLOW_REF = 'Other/Home/.github/workflows/request-triage.yml@refs/heads/dev'; },
    f => { f.env.GITHUB_EVENT_NAME = 'pull_request'; },
    f => { f.event.repository.id++; },
    f => { f.event.repository.full_name = 'Other/Home'; },
    f => { f.event.action = 'opened'; },
    f => { f.event.label.name = 'Triage:Untriaged'; },
    f => { f.event.issue.number = '15163\nother'; },
    f => { f.event.issue.pull_request = {}; },
    f => { f.event.sender.type = 'Bot'; },
    f => { f.env.GITHUB_ACTOR_ID = '1'; },
    f => { f.env.GITHUB_ACTOR = 'someone-else'; },
    f => { f.env.GITHUB_TRIGGERING_ACTOR = '../other'; },
    f => { f.env.GITHUB_RUN_ID = '0'; },
    f => { f.env.GITHUB_RUN_ATTEMPT = '9007199254740992'; },
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(prepare(f));
    assert.equal(f.calls.length, 0);
  }
});

test('rejects read-only or triage-only requesters and mismatching permission identities', async () => {
  for (const change of [
    f => { f.state.permissions.jeffkl.permission = 'read'; },
    f => { f.state.permissions.jeffkl.permission = 'triage'; },
    f => { f.state.permissions.jeffkl.permission = 'none'; },
    f => { f.state.permissions.jeffkl.user.id++; },
    f => { f.state.permissions.jeffkl.user.login = 'other'; },
    f => { f.state.permissions.jeffkl.user.type = 'Bot'; },
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(prepare(f), /write, maintain, or admin/);
    assert.equal(f.calls.length, 1);
  }
});

test('rechecks both the original labeler and a different workflow rerun actor', async () => {
  const f = fixture();
  f.env.GITHUB_TRIGGERING_ACTOR = 'other-maintainer';
  f.env.GITHUB_RUN_ATTEMPT = '2';
  f.state.permissions['other-maintainer'] = {
    permission: 'read', user: { login: 'other-maintainer', id: 123, type: 'User' },
  };
  await assert.rejects(prepare(f), /rerun actor/);
  f.state.permissions['other-maintainer'].permission = 'maintain';
  assert.equal((await prepare(f)).request_id, 'NuGet/Home:100:2');
  f.state.permissions.jeffkl.permission = 'read';
  await assert.rejects(prepare(f), /labeler/);
});

test('skips closed issues or removed request labels and refuses a changed issue identity', async () => {
  for (const [change, result] of [
    [f => { f.state.issue.state = 'closed'; }, 'closed-issue'],
    [f => { f.event.issue.state = 'closed'; }, 'closed-issue'],
    [f => { f.state.issue.labels = []; }, 'request-label-removed'],
  ]) {
    const f = fixture();
    change(f);
    assert.deepEqual(await prepare(f), { should_dispatch: false, result });
  }
  for (const change of [
    f => { f.state.issue.number++; },
    f => { f.state.issue.pull_request = {}; },
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(prepare(f), /expected Home issue/);
  }
});

test('dispatches once to the fixed target workflow with the expected inputs', async () => {
  const calls = [];
  const result = await dispatch({
    issueNumber: '15163', requestId: 'NuGet/Home:100:1', token: 'test-app-token',
    fetch: async (url, options) => {
      calls.push({ url, options });
      return new Response(JSON.stringify({
        workflow_run_id: 200,
        run_url: 'https://api.github.com/repos/NuGet/triage/actions/runs/200',
        html_url: 'https://github.com/NuGet/triage/actions/runs/200',
      }));
    },
  });
  assert.equal(result.result, 'dispatch-accepted');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.github.com/repos/NuGet/triage/actions/workflows/assess-issue.yml/dispatches');
  assert.equal(calls[0].options.redirect, 'error');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer test-app-token');
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    ref: 'main', inputs: {
      issue_number: '15163', mode: 'manual', dry_run: 'false', request_id: 'NuGet/Home:100:1',
    },
  });
  assert.equal((await dispatch({ issueNumber: '15163', requestId: 'NuGet/Home:100:1', token: 'test-app-token',
    fetch: async () => new Response(null, { status: 200 }),
  })).result, 'dispatch-accepted');
});

test('rejects invalid dispatch inputs and never retries or exposes credentials after dispatch failure', async () => {
  let calls = 0;
  const base = { issueNumber: '15163', requestId: 'NuGet/Home:100:1', token: 'test-app-token',
    fetch: async () => { calls++; throw new Error('test-app-token'); } };
  for (const change of [
    f => { f.issueNumber = '0'; },
    f => { f.issueNumber = '15163\nother'; },
    f => { f.requestId = 'Other/Home:100:1'; },
    f => { f.requestId = 'NuGet/Home:9007199254740992:1'; },
    f => { f.token = ''; },
  ]) {
    const f = { ...base };
    change(f);
    await assert.rejects(dispatch(f));
    assert.equal(calls, 0);
  }
  await assert.rejects(dispatch(base), error => /uncertain/.test(error.message) && !error.message.includes(base.token));
  assert.equal(calls, 1);
  await assert.rejects(dispatch({ ...base,
    fetch: async () => { calls++; return new Response(base.token, { status: 403 }); },
  }), error => /HTTP 403/.test(error.message) && !error.message.includes(base.token));
  assert.equal(calls, 2);
});

test('source validation transport confines its token, rejects HTTP failures, and bounds response sizes', async () => {
  const calls = [];
  const api = reader('source-only-token', async (url, options) => {
    calls.push({ url, options });
    return new Response(JSON.stringify({ number: 15163 }));
  });

  assert.deepEqual(await api('repos/NuGet/Home/issues/15163'), { number: 15163 });
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(calls[0].options.redirect, 'error');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer source-only-token');
  for (const endpoint of [
    'repos/NuGet/triage/issues/15163', 'repos/NuGet/Home/issues/15163?other',
    'repos/NuGet/Home/collaborators/../permission',
  ]) await assert.rejects(api(endpoint), /Unexpected source/);
  assert.equal(calls.length, 1);
  await assert.rejects(reader('source-only-token',
    async () => new Response('source-only-token', { status: 403 }))('repos/NuGet/Home/issues/15163'),
  error => /HTTP 403/.test(error.message) && !error.message.includes('source-only-token'));
  await assert.rejects(reader('source-only-token',
    async () => new Response('x'.repeat(2 * 1024 * 1024 + 1)))('repos/NuGet/Home/issues/15163'), /size limit/);
});

test('failed dispatch logs GitHub response details and correlation without leaking credentials or retrying', async t => {
  const logs = [];
  t.mock.method(console, 'log', line => logs.push(JSON.parse(line)));
  let calls = 0;
  await assert.rejects(dispatch({ issueNumber: '15163', requestId: 'NuGet/Home:100:1', token: 'fixture-app-secret',
    fetch: async () => {
      calls++;
      return new Response(JSON.stringify({ message: 'Internal Server Error fixture-app-secret',
        errors: [{ code: 'internal', message: 'fixture-app-secret' }] }),
      { status: 500, headers: { 'x-github-request-id': 'ABC:456', 'retry-after': '10', 'x-ratelimit-remaining': '200' } });
    },
  }), error => /uncertain/.test(error.message) && /HTTP 500/.test(error.message) &&
    /ABC:456/.test(error.message) && !error.message.includes('fixture-app-secret'));
  assert.equal(calls, 1);
  const failed = logs.find(line => line.event === 'github.request.failed');
  assert.equal(failed.github_request_id, 'ABC:456');
  assert.equal(failed.rate_limit_remaining, '200');
  assert.equal(failed.retry_after, '10');
  assert.equal(failed.phase, 'http');
  assert.equal(failed.errors[0].code, 'internal');
  assert.ok(!JSON.stringify(logs).includes('fixture-app-secret'));
  assert.ok(logs.some(line => line.request_id === 'NuGet/Home:100:1'));
});
