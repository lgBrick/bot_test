-- Схема единственной таблицы рекордов для Yandex Managed Service for YDB (Serverless)
-- Выполните этот SQL один раз в консоли Yandex Cloud -> ваша БД YDB -> Навигация / Запрос (YQL)

CREATE TABLE leaderboard (
    game       Utf8 NOT NULL,
    mode       Utf8 NOT NULL,
    user_id    Int64 NOT NULL,
    first_name Utf8 NOT NULL,
    score      Int64 NOT NULL,
    updated_at Uint64 NOT NULL,
    PRIMARY KEY (game, mode, user_id)
);
