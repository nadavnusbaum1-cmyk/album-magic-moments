-- Revert the Pixieset overlay import: remove any imported photos (and their
-- face-match/cluster references), then drop the column it added. Safe because the
-- reverted edge functions no longer reference pixieset rows or source_url.
delete from cluster_photo_matches where photo_id in (select id from photos where source = 'pixieset_import');
delete from photo_matches        where photo_id in (select id from photos where source = 'pixieset_import');
delete from photos               where source = 'pixieset_import';
alter table photos drop column if exists source_url;
