const fs = require('node:fs/promises');
const path = require('node:path');

const source = 'NuGet/Home';
const sourceId = 29996513;
const label = 'Triage:Requested';
const target = 'NuGet/triage';
const workflow = 'assess-issue.yml';
const loginPattern = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const positiveInteger = value => /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value));

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function safeText(value, secrets = []) {
  let text = String(value ?? '');
  const credentials = Object.entries(process.env)
    .filter(([name]) => /(?:TOKEN|SECRET|PASSWORD|PRIVATE_KEY|AUTHORIZATION|PAT)(?:_|$)/i.test(name))
    .map(([, value]) => value);
  for (const secret of [...secrets, ...credentials].filter(Boolean).sort((a, b) => b.length - a.length)) {
    text = text.replaceAll(secret, '[redacted]');
  }
  return text.replace(/\b(?:github_pat_[A-Za-z0-9_]+|gh[pousr]_[A-Za-z0-9_]+)\b/g, '[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/g, '$1[redacted]@')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
}

async function log(event, fields = {}, secrets = []) {
  const line = JSON.stringify({ timestamp: new Date().toISOString(), event,
    run_id: process.env.GITHUB_RUN_ID, run_attempt: process.env.GITHUB_RUN_ATTEMPT,
    workflow_sha: process.env.GITHUB_WORKFLOW_SHA, request_id: process.env.REQUEST_ID, ...fields },
  (_key, value) => typeof value === 'string' ? safeText(value, secrets) : value);
  console.log(line);
  if (process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_TEMP) {
    const directory = path.join(process.env.RUNNER_TEMP, 'issue-workflow-diagnostics');
    try {
      await fs.mkdir(directory, { recursive: true });
      await fs.appendFile(path.join(directory, 'events.jsonl'), line + '\n');
    } catch (error) {
      console.error(JSON.stringify({ event: 'diagnostics.write_failed', error: safeText(error.message, secrets) }));
    }
  }
}

async function responseFor(endpoint, options, fetch, token) {
  const started = Date.now();
  const details = { method: options.method, endpoint };
  await log('github.request.started', details, [token]);
  let phase = 'transport';
  try {
    const response = await fetch(`https://api.github.com/${endpoint}`, options);
    Object.assign(details, { status: response.status, github_request_id: response.headers.get('x-github-request-id'),
      retry_after: response.headers.get('retry-after'), rate_limit_remaining: response.headers.get('x-ratelimit-remaining'),
      rate_limit_reset: response.headers.get('x-ratelimit-reset'),
      accepted_permissions: response.headers.get('x-accepted-github-permissions') });
    phase = 'response_body';
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body ?? []) {
      bytes += chunk.length;
      requireValue(bytes <= 2 * 1024 * 1024, 'Source validation response exceeds its size limit.');
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    if (response.status !== 200) {
      phase = 'http';
      let value;
      try { value = JSON.parse(text); } catch { value = { message: text }; }
      details.message = safeText(value?.message ?? 'No response message.', [token]).slice(0, 2000);
      details.errors = Array.isArray(value?.errors) ? value.errors.slice(0, 8).map(error =>
        typeof error === 'string' ? safeText(error, [token]).slice(0, 1000) :
          Object.fromEntries(['resource', 'field', 'code', 'message'].filter(key =>
            typeof error?.[key] === 'string').map(key => [key, safeText(error[key], [token]).slice(0, 1000)]))) : undefined;
      throw new Error(`GitHub API ${options.method} ${endpoint} returned HTTP ${response.status}: ${details.message}` +
        ` (GitHub request ID: ${details.github_request_id ?? 'unavailable'}).`);
    }
    phase = 'json';
    const value = options.method === 'POST' && !text ? null : JSON.parse(text);
    await log('github.request.completed', { ...details, response_bytes: bytes, elapsed_ms: Date.now() - started }, [token]);
    return value;
  } catch (error) {
    await log('github.request.failed', { ...details, phase, elapsed_ms: Date.now() - started,
      error: safeText(error.message, [token]), code: error.code ?? error.cause?.code }, [token]);
    throw new Error(safeText(error.message, [token]), { cause: error });
  }
}

function headers(token) {
  requireValue(typeof token === 'string' && token.length > 0, 'A GitHub token is required.');
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2026-03-10',
    'Content-Type': 'application/json',
  };
}

function reader(token, fetch = globalThis.fetch) {
  return async endpoint => {
    requireValue(/^repos\/NuGet\/Home\/(?:issues\/[1-9]\d*|collaborators\/[A-Za-z0-9-]+\/permission)$/.test(endpoint),
      'Unexpected source API endpoint.');
    return responseFor(endpoint, {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(30000), headers: headers(token),
    }, fetch, token);
  };
}

async function prepare({ event, env, api }) {
  requireValue(env.GITHUB_REPOSITORY === source && env.GITHUB_REF === 'refs/heads/dev' &&
    env.GITHUB_WORKFLOW_REF === `${source}/.github/workflows/request-triage.yml@refs/heads/dev` &&
    env.GITHUB_EVENT_NAME === 'issues' && event.repository?.id === sourceId &&
    event.repository.full_name === source && event.action === 'labeled' && event.label?.name === label,
  'Unexpected trusted issue-label workflow context.');
  const issue = event.issue;
  requireValue(positiveInteger(issue?.number) && !issue.pull_request &&
    ['open', 'closed'].includes(issue.state), 'The event must identify a Home issue, not a pull request.');
  requireValue(event.sender?.type === 'User' && loginPattern.test(event.sender.login) &&
    positiveInteger(event.sender.id) && String(event.sender.id) === env.GITHUB_ACTOR_ID &&
    event.sender.login === env.GITHUB_ACTOR && loginPattern.test(env.GITHUB_TRIGGERING_ACTOR ?? '') &&
    positiveInteger(env.GITHUB_RUN_ID) && positiveInteger(env.GITHUB_RUN_ATTEMPT),
  'The label request must identify its human actor and workflow attempt.');

  const requesters = [...new Set([event.sender.login, env.GITHUB_TRIGGERING_ACTOR])];
  for (const login of requesters) {
    const permission = await api(`repos/${source}/collaborators/${login}/permission`);
    requireValue(permission.user?.login?.toLowerCase() === login.toLowerCase() &&
      permission.user.type === 'User' && positiveInteger(permission.user.id) &&
      (login !== event.sender.login || permission.user.id === event.sender.id) &&
      ['write', 'maintain', 'admin'].includes(permission.permission),
    'The labeler and any rerun actor must have write, maintain, or admin access to NuGet/Home.');
  }
  const current = await api(`repos/${source}/issues/${issue.number}`);
  requireValue(current.number === issue.number && !current.pull_request &&
    ['open', 'closed'].includes(current.state) && Array.isArray(current.labels),
  'The current source item is not the expected Home issue.');
  if (issue.state !== 'open' || current.state !== 'open') {
    return { should_dispatch: false, result: 'closed-issue' };
  }
  if (!current.labels.some(value => value.name === label)) {
    return { should_dispatch: false, result: 'request-label-removed' };
  }
  return { should_dispatch: true, result: 'ready', issue_number: String(issue.number),
    request_id: `${source}:${env.GITHUB_RUN_ID}:${env.GITHUB_RUN_ATTEMPT}` };
}

async function dispatch({ issueNumber, requestId, token, fetch = globalThis.fetch }) {
  requireValue(positiveInteger(issueNumber) &&
    /^NuGet\/Home:[1-9]\d*:[1-9]\d*$/.test(requestId ?? '') &&
    requestId.split(':').slice(1).every(positiveInteger), 'Invalid prepared dispatch identifiers.');
  const options = {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000), headers: headers(token),
    body: JSON.stringify({ ref: 'main', inputs: {
      issue_number: String(issueNumber), mode: 'manual', dry_run: 'false', request_id: requestId,
    } }),
  };
  await log('dispatch.started', { issue_number: String(issueNumber), request_id: requestId }, [token]);
  let response;
  try {
    response = await responseFor(`repos/${target}/actions/workflows/${workflow}/dispatches`, options, fetch, token);
  } catch (error) {
    throw new Error('Dispatch outcome is uncertain. Inspect target workflow runs before retrying; no automatic retry was made. ' +
      safeText(error.message, [token]), { cause: error });
  }
  await log('dispatch.accepted', { issue_number: String(issueNumber), request_id: requestId,
    target_run_id: positiveInteger(response?.workflow_run_id) ? String(response.workflow_run_id) : undefined }, [token]);
  return { result: 'dispatch-accepted', issue_number: String(issueNumber), request_id: requestId };
}

async function main() {
  if (process.argv[2] === 'summary') {
    const steps = JSON.parse(process.env.WORKFLOW_STEPS ?? '{}');
    const result = { steps: Object.entries(steps).map(([id, value]) => ({ id, outcome: value.outcome, conclusion: value.conclusion })) };
    await log('job.summary', result);
    await fs.appendFile(process.env.GITHUB_STEP_SUMMARY,
      '## Issue workflow diagnostics\n\n```json\n' + JSON.stringify(result, null, 2) +
      '\n```\n\nAPI logs include the endpoint, response message, request ID, rate limits, and elapsed time. ' +
      'Dispatch errors are not automatically retried because acceptance may be uncertain.\n');
    return;
  }
  await log('job.started', { operation: process.argv[2] });
  if (process.argv[2] === 'prepare') {
    const result = await prepare({
      event: JSON.parse(await fs.readFile(process.env.GITHUB_EVENT_PATH, 'utf8')),
      env: process.env, api: reader(process.env.GITHUB_TOKEN),
    });
    await fs.appendFile(process.env.GITHUB_OUTPUT,
      `should_dispatch=${result.should_dispatch}\nissue_number=${result.issue_number ?? ''}\n` +
      `request_id=${result.request_id ?? ''}\n`);
    console.log(JSON.stringify(result));
    await log('request.decision', result);
    if (!result.should_dispatch) {
      await fs.appendFile(process.env.GITHUB_STEP_SUMMARY,
        `No workflow dispatch: ${result.result}.\n`);
    }
    return;
  }
  requireValue(process.argv[2] === 'dispatch', 'Expected prepare or dispatch.');
  const result = await dispatch({ issueNumber: process.env.ISSUE_NUMBER,
    requestId: process.env.REQUEST_ID, token: process.env.TRIAGE_DISPATCH_TOKEN });
  console.log(JSON.stringify(result));
  await fs.appendFile(process.env.GITHUB_STEP_SUMMARY,
    `Workflow dispatch accepted for ${source}#${result.issue_number}.\n\n` +
    `Request: \`${result.request_id}\`.\n\n` +
    'Inspect the target workflow for the result.\n');
}

module.exports = { prepare, dispatch, reader, safeText };
if (require.main === module) main().catch(async error => {
  const message = safeText(error.message).slice(0, 4000);
  try {
    await log('job.failed', { operation: process.argv[2], error: message,
      stack: safeText(error.stack ?? '').slice(0, 8000) });
    if (process.env.GITHUB_STEP_SUMMARY) await fs.appendFile(process.env.GITHUB_STEP_SUMMARY,
      '## Issue workflow failed\n\n```text\n' + message.replaceAll('`', '\\u0060') + '\n```\n');
  } catch (diagnosticError) {
    console.error('Cannot preserve diagnostics: ' + safeText(diagnosticError.message));
  }
  console.error('::error::' + message.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A'));
  process.exitCode = 1;
});
