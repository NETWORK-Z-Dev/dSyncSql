import mysql from "mysql2/promise";
import Logger from "@hackthedev/terminal-logger"
import {spawn} from "node:child_process";
import fs from "fs";

export default class dSyncSql {
    constructor({
                    host,
                    user,
                    password,
                    database,
                    port,
                    waitForConnections = true,
                    connectionLimit = 10,
                    queueLimit = 0,
                }) {

        if(!host) throw new Error('host address is required');
        if(!user) throw new Error('username is required');
        if(!database) throw new Error('database is required');
        if(!port) port = 3306;

        this.connection_info = {host, user, password, database};
        this.pool_config = {
            host,
            port,
            user,
            password,
            database,
            waitForConnections,
            connectionLimit,
            queueLimit: 0,
            typeCast: function (field, next) {
                if (field.type === "TINY" && field.length === 1) {
                    return field.string() === "1";
                }
                return next();
            },
        };

        this.pool = null;
        this.ready = this._init();
    }

    async _init() {
        await this._ensureDatabase();
        this.pool = mysql.createPool(this.pool_config);
    }

    async _ensureDatabase() {
        const { host, port, user, password, database } = this.pool_config;

        const tmp = await mysql.createConnection({ host, port, user, password });

        try {
            await tmp.execute(
                `CREATE DATABASE IF NOT EXISTS \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`
            );
            Logger.info(`database "${database}" ready`);
        } catch(err) {
            Logger.error('error creating database:', err);
            throw err;
        } finally {
            await tmp.end();
        }
    }

    async queryDatabase(query, params, retryCount = 3) {
        await this.ready;

        let connection;

        try {
            connection = await this.pool.getConnection();
            const [results] = await connection.execute(query, params);
            return results;
        } catch (err) {
            if (err.code === 'ER_LOCK_DEADLOCK' && retryCount > 0) {
                Logger.warn('deadlock detected, retrying transaction...', retryCount);
                await new Promise(resolve => setTimeout(resolve, 100));
                return this.queryDatabase(query, params, retryCount - 1);
            } else {
                Logger.error('sql error executing query:');
                Logger.error(err);
                throw err;
            }
        } finally {
            if (connection) connection.release();
        }
    }

    async exportDatabase(outFile) {
        if(!outFile) throw new Error('Output File path is required');
        return await new Promise((resolve, reject) => {
            const dump = spawn("mariadb-dump", [
                "-h", this.connection_info.host,
                "-u", this.connection_info.user,
                `-p${this.connection_info.password}`,
                this.connection_info.database
            ]);

            const stream = fs.createWriteStream(outFile);

            dump.stdout.pipe(stream);
            dump.stderr.on("data", d => reject(d.toString()));
            dump.on("close", code => code === 0 ? resolve() : reject(code));
        });
    }

    async waitForConnection() {
        while (true) {
            try {
                let conn = await this.pool.getConnection();
                await conn.ping();
                conn.release();
                return;
            } catch {
                await new Promise((r) => setTimeout(r, 1000));
            }
        }
    }

    async queryDatabase(query, params, retryCount = 3) {
        let connection;

        try {
            connection = await this.pool.getConnection();
            const [results] = await connection.execute(query, params);
            return results;
        } catch (err) {
            if (err.code === 'ER_LOCK_DEADLOCK' && retryCount > 0) {
                Logger.warn('Deadlock detected, retrying transaction...', retryCount);
                // wait for a short period before retrying
                await new Promise(resolve => setTimeout(resolve, 100));
                return this.queryDatabase(query, params, retryCount - 1);
            } else {
                Logger.error('SQL Error executing query:');
                Logger.error(err);
                throw err;
            }
        } finally {
            if (connection) connection.release();
        }
    }

    async checkAndCreateTable(table) {
        const query = `
            SELECT COUNT(*)
            FROM information_schema.tables
            WHERE table_schema = ?
              AND table_name = ?
        `;

        try {
            const results = await this.queryDatabase(query, [this.connection_info.database, table.name]);
            const tableExists = results[0]['COUNT(*)'] > 0;

            if (tableExists) {
                await this.checkAndCreateColumns(table);
            } else {
                await this.createTable(table);
            }
        } catch (err) {
            Logger.error('Error in checkAndCreateTable:', err);
        }
    }

    async checkAndCreateColumns(table) {
        const query = `
            SELECT COLUMN_NAME, IS_NULLABLE, COLUMN_TYPE, COLUMN_DEFAULT
            FROM information_schema.columns
            WHERE table_schema = ?
              AND table_name = ?
        `;

        try {
            const results = await this.queryDatabase(query, [this.connection_info.database, table.name]);
            const existingColumns = results.map(row => row.COLUMN_NAME);
            const missingColumns = table.columns.filter(col => !existingColumns.includes(col.name));

            if (missingColumns.length > 0) {
                console.log(`Adding missing columns to table "${table.name}":`, missingColumns);
                await this.addMissingColumns(table.name, missingColumns);
            } else {
                //console.log(`All columns in table "${table.name}" are up to date.`);
            }
        } catch (err) {
            Logger.error('Error in checkAndCreateColumns:', err);
        }
    }

    async createTable(table) {
        const columns = [...table.columns];

        if (table.keys) {
            for (const key of table.keys) {
                columns.push(`${key.name} ${key.type}`);
            }
        }

        const columnsDefinition = columns
            .map(col => typeof col === "string" ? col : `${col.name} ${col.type}`)
            .join(", ");

        const createTableQuery = mysql.format(
            `
        CREATE TABLE ??
        (
            ${columnsDefinition}
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
        `,
            [table.name]
        );

        console.log("Executing CREATE TABLE query:", createTableQuery);
        await this.queryDatabase(createTableQuery);
    }


    async addMissingColumns(tableName, columns) {
        const alter = columns
            .map(col => `ADD COLUMN ${col.name} ${col.type}`)
            .join(", ");

        const query = mysql.format(
            `ALTER TABLE ?? ${alter}`,
            [tableName]
        );

        await this.queryDatabase(query);
    }


    async addKeys(table) {
        const keysQueries = table.keys.map(key => `ADD ${key.name} ${key.type}`).join(', ');
        const keysQuery = mysql.format(
            `ALTER TABLE ?? ${keysQueries}`,
            [table.name]
        );

        try {
            console.log('Executing ADD KEYS query:', keysQuery);
            await this.queryDatabase(keysQuery);
        } catch (err) {
            Logger.error('Error in addKeys:', err);
        }
    }


    async addAutoIncrement(table) {
        const autoIncrementQuery = mysql.format(
            `ALTER TABLE ? MODIFY ${table.autoIncrement}`,
            [table.name]
        );

        try {
            console.log('Executing AUTO_INCREMENT query:', autoIncrementQuery);
            await this.queryDatabase(autoIncrementQuery);
        } catch (err) {
            Logger.error('Error in addAutoIncrement:', err);
        }
    }

    static async testConnection({ host, username, password, database, port = 3306 }) {
        let connection;

        try {
            connection = await mysql.createConnection({
                host,
                user: username,
                password,
                database,
                port,
                connectTimeout: 5000
            });

            await connection.query("SELECT 1");

            return true;
        } catch {
            return false;
        } finally {
            await connection?.end();
        }
    }
}
