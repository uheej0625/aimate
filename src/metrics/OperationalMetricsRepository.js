// Deliberately independent of application startup and GenerationRepository writes.
export class OperationalMetricsRepository {
  constructor(database) {
    this.database = database;
  }

  page({ since, until, character, channel, afterId = 0, limit }) {
    const filters = ["id > ?", "createdAt >= ?", "createdAt < ?"];
    const values = [afterId, since.getTime(), until.getTime()];
    if (character) {
      filters.push("characterId = ?");
      values.push(character);
    }
    if (channel) {
      filters.push("channelId = ?");
      values.push(channel);
    }
    // Prisma SQLite DateTime fields are stored as epoch milliseconds.
    return this.database
      .prepare(
        `SELECT id, characterId, channelId, type, status,
      metadata, apiResponse, output, input, createdAt, discardedAt
      FROM Generation WHERE ${filters.join(" AND ")} ORDER BY id LIMIT ?`,
      )
      .all(...values, limit);
  }
}
