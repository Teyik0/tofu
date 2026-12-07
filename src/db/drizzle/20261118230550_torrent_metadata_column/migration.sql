ALTER TABLE `torrents` ADD `metadata` text;--> statement-breakpoint
UPDATE `torrents`
SET `metadata` = json_extract(`value`, '$.metadata'),
  `value` = json_remove(`value`, '$.metadata');
