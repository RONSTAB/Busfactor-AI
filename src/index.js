import Resolver from '@forge/resolver';
import api, { route, storage } from '@forge/api';

const resolver = new Resolver();

resolver.define('analyzeProject', async (req) => {
  const projectKey = req.context.extension?.project?.key;
  if (!projectKey) {
    throw new Error('Could not detect Jira project key.');
  }

  const jql = `project = "${projectKey}" ORDER BY updated DESC`;
  const response = await api.asUser().requestJira(
    route`/rest/api/3/search/jql?jql=${jql}&maxResults=100&fields=summary,status,priority,assignee,reporter,components,labels,updated`
  );

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Jira API error (${response.status}): ${errText}`);
  }

  const data = await response.json();
  const issues = data.issues || [];
  const areaMap = {};

  for (const issue of issues) {
    const fields = issue.fields || {};
    const components = (fields.components || []).map((c) => c.name);
    const labels = fields.labels || [];
    const areas =
      components.length > 0
        ? components
        : labels.length > 0
        ? [labels[0]]
        : ['General'];

    const ownerName = fields.assignee?.displayName || 'Unassigned';
    const ownerAccountId = fields.assignee?.accountId || 'unassigned';
    const isDone = fields.status?.statusCategory?.key === 'done';

    for (const area of areas) {
      if (!areaMap[area]) {
        areaMap[area] = {
          name: area,
          totalIssues: 0,
          openIssues: 0,
          owners: {},
          issues: [],
        };
      }

      areaMap[area].totalIssues += 1;
      if (!isDone) areaMap[area].openIssues += 1;

      if (!areaMap[area].owners[ownerAccountId]) {
        areaMap[area].owners[ownerAccountId] = {
          accountId: ownerAccountId,
          name: ownerName,
          count: 0,
        };
      }
      areaMap[area].owners[ownerAccountId].count += 1;

      areaMap[area].issues.push({
        key: issue.key,
        summary: fields.summary,
        status: fields.status?.name || 'Unknown',
        priority: fields.priority?.name || 'Medium',
        assignee: ownerName,
        isDone,
      });
    }
  }

  const areas = Object.values(areaMap).map((area) => {
    const rankedOwners = Object.values(area.owners)
      .filter((o) => o.accountId !== 'unassigned')
      .sort((a, b) => b.count - a.count);

    const assignedTotal = rankedOwners.reduce((sum, o) => sum + o.count, 0) || 1;

    let cumulative = 0;
    let busFactor = 0;
    for (const owner of rankedOwners) {
      cumulative += owner.count;
      busFactor += 1;
      if (cumulative / assignedTotal >= 0.5) break;
    }

    const topOwner = rankedOwners[0] || { name: 'Unassigned', count: 0 };
    const topSharePct =
      rankedOwners.length > 0
        ? Math.round((topOwner.count / assignedTotal) * 100)
        : 0;
    const backupOwner = rankedOwners[1] || null;

    let risk = 'Healthy';
    if (busFactor <= 1 && topSharePct >= 70 && area.totalIssues >= 2) {
      risk = 'Critical';
    } else if (busFactor <= 1 || topSharePct >= 55) {
      risk = 'Warning';
    }

    return {
      name: area.name,
      totalIssues: area.totalIssues,
      openIssues: area.openIssues,
      busFactor: rankedOwners.length === 0 ? 0 : busFactor,
      risk,
      topOwner: topOwner.name,
      topSharePct,
      backupOwner: backupOwner ? backupOwner.name : 'a designated backup',
      owners: rankedOwners.map((o) => ({
        name: o.name,
        count: o.count,
        sharePct: Math.round((o.count / assignedTotal) * 100),
      })),
      criticalIssues: area.issues.filter((i) => !i.isDone).slice(0, 5),
    };
  });

  const riskOrder = { Critical: 0, Warning: 1, Healthy: 2 };
  areas.sort(
    (a, b) => riskOrder[a.risk] - riskOrder[b.risk] || b.topSharePct - a.topSharePct
  );

  return {
    projectKey,
    totalIssuesScanned: issues.length,
    generatedAt: new Date().toISOString(),
    summary: {
      criticalCount: areas.filter((a) => a.risk === 'Critical').length,
      warningCount: areas.filter((a) => a.risk === 'Warning').length,
      healthyCount: areas.filter((a) => a.risk === 'Healthy').length,
    },
    areas,
  };
});

resolver.define('saveHandoverPack', async (req) => {
  const { projectKey, areaName, pack } = req.payload;
  const key = `handover:${projectKey}:${areaName.toLowerCase().replace(/\s+/g, '-')}`;
  const entry = {
    ...pack,
    savedAt: new Date().toISOString(),
  };
  await storage.set(key, entry);
  return entry;
});

resolver.define('getHandoverPack', async (req) => {
  const { projectKey, areaName } = req.payload;
  const key = `handover:${projectKey}:${areaName.toLowerCase().replace(/\s+/g, '-')}`;
  const existing = await storage.get(key);
  return existing || null;
});

export const handler = resolver.getDefinitions();
