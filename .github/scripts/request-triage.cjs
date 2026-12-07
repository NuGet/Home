const fs = require('node:fs/promises');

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
    const response = await fetch(`https://api.github.com/${endpoint}`, {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(30000), headers: headers(token),
    });
    requireValue(response.status === 200, `Source validation failed with HTTP ${response.status}.`);
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      requireValue(bytes <= 2 * 1024 * 1024, 'Source validation response exceeds its size limit.');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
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
  let response;
  try {
    response = await fetch(`https://api.github.com/repos/${target}/actions/workflows/${workflow}/dispatches`, options);
  } catch {
    throw new Error('Dispatch outcome is uncertain. Inspect private triage runs before retrying; no automatic retry was made.');
  }
  requireValue(response.status === 200,
    `Private workflow dispatch returned HTTP ${response.status}. Inspect private triage before retrying.`);
  return { result: 'dispatch-accepted', issue_number: String(issueNumber), request_id: requestId };
}

async function main() {
  if (process.argv[2] === 'prepare') {
    const result = await prepare({
      event: JSON.parse(await fs.readFile(process.env.GITHUB_EVENT_PATH, 'utf8')),
      env: process.env, api: reader(process.env.GITHUB_TOKEN),
    });
    await fs.appendFile(process.env.GITHUB_OUTPUT,
      `should_dispatch=${result.should_dispatch}\nissue_number=${result.issue_number ?? ''}\n` +
      `request_id=${result.request_id ?? ''}\n`);
    console.log(JSON.stringify(result));
    if (!result.should_dispatch) {
      await fs.appendFile(process.env.GITHUB_STEP_SUMMARY,
        `No assessment requested: ${result.result}.\n`);
    }
    return;
  }
  requireValue(process.argv[2] === 'dispatch', 'Expected prepare or dispatch.');
  const result = await dispatch({ issueNumber: process.env.ISSUE_NUMBER,
    requestId: process.env.REQUEST_ID, token: process.env.TRIAGE_DISPATCH_TOKEN });
  console.log(JSON.stringify(result));
  await fs.appendFile(process.env.GITHUB_STEP_SUMMARY,
    `Private assessment dispatch accepted for ${source}#${result.issue_number}.\n\n` +
    `Request: \`${result.request_id}\`.\n\n` +
    'Acceptance does not confirm assessment execution or publication. Inspect private triage for the result.\n');
}

module.exports = { prepare, dispatch, reader };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
