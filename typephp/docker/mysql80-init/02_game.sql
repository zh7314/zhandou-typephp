-- Saltline Coop 结算落库表（MySQL 8.0 / 5.7 双语兼容；字符集统一 utf8mb4 + utf8mb4_general_ci）
-- 仅首次初始化空卷时由 docker-entrypoint-initdb.d 执行；已有库请手工迁移。
-- 说明：v1 MySQL 为可选依赖（compose 里 mysql80 默认注释态）；DB 不可用时联机照常，
-- 只是结算不落库（MatchRecorder 落库失败只记 coop 日志，不阻塞转发路径）。

CREATE TABLE IF NOT EXISTS typephp_test.game_match (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  room_code VARCHAR(8) NOT NULL COMMENT '4 位房间码',
  started_at BIGINT UNSIGNED NOT NULL COMMENT '开局时间（毫秒，host start 帧的 startedAt）',
  ended_at BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '结算时间（毫秒）',
  duration INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '对局时长（秒，0..10800）',
  relays TINYINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '已切继电器数（0..3）',
  outcome VARCHAR(16) NOT NULL DEFAULT 'abort' COMMENT 'win|fail|abort',
  score INT UNSIGNED NOT NULL DEFAULT 0,
  player_count TINYINT UNSIGNED NOT NULL DEFAULT 0,
  party TEXT NOT NULL COMMENT '队员战绩 JSON：[{pid,name,kills,revives}]',
  created_at INT UNSIGNED NOT NULL COMMENT '落库时间（unix 秒）',
  PRIMARY KEY (id),
  UNIQUE KEY uk_room_started (room_code, started_at),
  KEY idx_outcome_score (outcome, score),
  KEY idx_created_at (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS typephp_test.game_player_stat (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  match_id BIGINT UNSIGNED NOT NULL,
  room_code VARCHAR(8) NOT NULL,
  uid VARCHAR(96) NOT NULL DEFAULT '',
  pid VARCHAR(8) NOT NULL DEFAULT '',
  name VARCHAR(64) NOT NULL DEFAULT '',
  kills INT UNSIGNED NOT NULL DEFAULT 0,
  revives INT UNSIGNED NOT NULL DEFAULT 0,
  outcome VARCHAR(16) NOT NULL DEFAULT 'abort',
  score INT UNSIGNED NOT NULL DEFAULT 0,
  duration INT UNSIGNED NOT NULL DEFAULT 0,
  created_at INT UNSIGNED NOT NULL,
  PRIMARY KEY (id),
  KEY idx_uid_created (uid, created_at),
  KEY idx_match (match_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- 已有库手工迁移（与上面 CREATE 等价，按需执行一次）：
-- ALTER TABLE typephp_test.game_match CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci;
-- ALTER TABLE typephp_test.game_player_stat CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci;