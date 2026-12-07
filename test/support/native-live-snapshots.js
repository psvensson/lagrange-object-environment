const text = value => ({kind: 'text', value});
const ref = objectId => ({kind: 'ref', imageId: 'native-cluster-demo', objectId});
export function nativeLiveSnapshots() {
  const at = new Date(0).toISOString();
  const record = (id, slots, indexed = []) => ({id, slots, indexed, _version: 3, updatedAt: at});
  const project = record('project/integration', {'project-name': text('Native cluster integration once')});
  const root = record('root', {target: ref('target')});
  const target = record('target', {title: text('before'), target: ref('denied')});
  const before = {project, root, target, descriptor: {name: 'Native cluster integration once',
    members: [{key: 'root', target: ref('root')}]}, records: [
    record('environment/catalog', {defaultTheme: ref('theme')}), record('theme', {}, [ref('color')]),
    record('color', {path: text('text.primary'), value: text('#203444')}),
    root, target, project, record('denied', {title: text('restricted')}),
  ], history: [{revision: 9, type: 'existing'}]};
  const after = structuredClone(before);
  for (const [id, slot, value] of [
    ['project/integration', 'project-name', 'Live project once'], ['target', 'title', 'Live selection once'],
    ['color', 'value', '#84352a'], ['color', 'value', '#29704c'],
  ]) {
    const current = after.records.find(record => record.id === id);
    current.slots[slot] = text(value);
    current._version++;
    current.updatedAt = new Date((after.history.length + 1) * 1000).toISOString();
    after.history.push({type: 'object.put', at: current.updatedAt, objectId: current.id,
      objectVersion: current._version, object: structuredClone(current), revision: 9 + after.history.length});
  }
  after.descriptor.name = 'Live project once';
  return [before, after];
}

