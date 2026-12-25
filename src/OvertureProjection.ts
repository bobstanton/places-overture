import { parquetSchema, type FileMetaData } from 'hyparquet';

export function attributionProjection(metadata: FileMetaData): FileMetaData {
  const sources = parquetSchema(metadata).children.find(child => child.element.name === 'sources');
  const list = sources?.children[0];
  const item = list?.children[0];

  if (!item || list.element.name !== 'list' || item.element.name !== 'element') return metadata;
  const fields = new Set(['dataset', 'license']);
  const keep = item.children.filter(child => fields.has(child.element.name) && child.count === 1);
  const start = metadata.schema.indexOf(item.element);

  if (start < 0 || keep.length !== fields.size || keep.length === item.children.length) return metadata;
  const schema = metadata.schema.slice();

  schema.splice(start, item.count, { ...item.element, num_children: keep.length }, ...keep.map(child => child.element));

  return {
    ...metadata, schema,
    row_groups: metadata.row_groups.map(group => ({
      ...group,
      columns: group.columns.filter(column => {
        const path = column.meta_data?.path_in_schema;

        return path?.[0] !== 'sources' || fields.has(path[3]);
      }),
    })),
  };
}
