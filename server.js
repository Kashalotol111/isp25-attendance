const express = require('express');
const { Pool } = require('pg');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 10000;

// Увеличенный лимит для загрузки документов и фото в ДЗ
app.use(express.json({ limit: '12mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

// Проверка прав старосты (admin) и зам. старосты (zam)
function canManage(role) {
    return role === 'admin' || role === 'zam';
}

// Автоматическое создание недостающих таблиц и колонок при запуске
async function initDatabase() {
    try {
        await pool.query(`ALTER TABLE schedule ADD COLUMN IF NOT EXISTS room VARCHAR(50);`);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS schedule_overrides (
                id SERIAL PRIMARY KEY,
                schedule_id INTEGER NOT NULL,
                date VARCHAR(20) NOT NULL,
                subject TEXT,
                teacher TEXT,
                room VARCHAR(50),
                is_replacement BOOLEAN DEFAULT FALSE,
                is_cancelled BOOLEAN DEFAULT FALSE,
                UNIQUE(schedule_id, date)
            );
        `);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS uploaded_files (
                id SERIAL PRIMARY KEY,
                filename TEXT NOT NULL,
                mime_type TEXT NOT NULL,
                data_base64 TEXT NOT NULL,
                created_at TIMESTAMP DEFAULT NOW()
            );
        `);
        console.log('Таблицы БД проверены и готовы к работе');
    } catch (err) {
        console.error('Ошибка инициализации таблиц БД:', err.message);
    }
}
initDatabase();

// Авторизация
app.post('/api/login', async (req, res) => {
    const { login, password } = req.body;
    try {
        const query = `SELECT id, login, full_name, subgroup, role FROM users WHERE login = $1 AND password = $2`;
        const result = await pool.query(query, [login, password]);
        if (result.rows.length === 0) return res.status(401).json({ error: 'Неверный логин или пароль' });
        res.json(result.rows[0]);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Список студентов (включая зама для отметки посещаемости)
app.get('/api/students', async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT id, full_name as name, subgroup, login 
            FROM users 
            WHERE role IN ('student', 'zam') 
            ORDER BY full_name
        `);
        res.json(result.rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Расписание с учётом ДЗ, замен, отмен и аудиторий на конкретную дату
app.get('/api/schedule', async (req, res) => {
    const { week, date, day, user_id, role } = req.query;
    try {
        let query = `
            SELECT s.*,
                   h.homework as date_hw,
                   h.homework_file as date_file,
                   o.subject as ov_subject,
                   o.teacher as ov_teacher,
                   o.room as ov_room,
                   o.is_replacement,
                   o.is_cancelled
            FROM schedule s
            LEFT JOIN homeworks h ON s.id = h.schedule_id AND h.date = $1
            LEFT JOIN schedule_overrides o ON s.id = o.schedule_id AND o.date = $1
            WHERE 1=1
        `;
        let params = [date || null];

        if (week && week !== 'all') {
            params.push(week);
            query += ` AND s.week_type = $${params.length}`;
        }
        if (day && day !== 'all') {
            params.push(day);
            query += ` AND s.day_of_week = $${params.length}`;
        }

        query += ` ORDER BY CASE s.day_of_week 
            WHEN 'Понедельник' THEN 1 WHEN 'Вторник' THEN 2 WHEN 'Среда' THEN 3 
            WHEN 'Четверг' THEN 4 WHEN 'Пятница' THEN 5 WHEN 'Суббота' THEN 6 ELSE 7 END, s.pair_number ASC`;

        const result = await pool.query(query, params);

        let rows = result.rows.map(row => ({
            ...row,
            subject: (row.ov_subject !== null && row.ov_subject !== '') ? row.ov_subject : row.subject,
            teacher: (row.ov_teacher !== null && row.ov_teacher !== '') ? row.ov_teacher : row.teacher,
            room: row.ov_room !== null ? row.ov_room : row.room,
            is_replacement: Boolean(row.is_replacement),
            is_cancelled: Boolean(row.is_cancelled),
            homework: row.date_hw !== null ? row.date_hw : row.homework,
            homework_file: row.date_file !== null ? row.date_file : row.homework_file
        }));

        // Фильтрация подгрупп для обычных студентов
        if (role === 'student' && user_id) {
            const userRes = await pool.query(`SELECT subgroup FROM users WHERE id = $1`, [user_id]);
            if (userRes.rows.length > 0) {
                const userSubgroup = String(userRes.rows[0].subgroup || '').trim();
                if (userSubgroup) {
                    rows = rows.filter(item => {
                        const itemSub = String(item.subgroup || '').trim();
                        return !itemSub || itemSub === 'Общая' || itemSub === 'общая' || itemSub === userSubgroup;
                    });
                }
            }
        }

        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Сохранение ДЗ на конкретную дату (Староста и Зам)
app.post('/api/schedule/update', async (req, res) => {
    const { schedule_id, date, homework, homework_file, userRole } = req.body;
    if (!canManage(userRole)) return res.status(403).json({ error: 'Нет прав!' });

    try {
        await pool.query(
            `INSERT INTO homeworks (date, schedule_id, homework, homework_file) 
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (date, schedule_id) 
             DO UPDATE SET homework = EXCLUDED.homework, homework_file = EXCLUDED.homework_file`,
            [date, schedule_id, homework || '', homework_file || '']
        );
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Сохранение замен, отмен и аудиторий на конкретную дату (Староста и Зам)
app.post('/api/schedule/override', async (req, res) => {
    const { schedule_id, date, subject, teacher, room, is_replacement, is_cancelled, userRole } = req.body;
    if (!canManage(userRole)) return res.status(403).json({ error: 'Нет прав!' });

    try {
        await pool.query(
            `INSERT INTO schedule_overrides (schedule_id, date, subject, teacher, room, is_replacement, is_cancelled)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (schedule_id, date)
             DO UPDATE SET
                subject = EXCLUDED.subject,
                teacher = EXCLUDED.teacher,
                room = EXCLUDED.room,
                is_replacement = EXCLUDED.is_replacement,
                is_cancelled = EXCLUDED.is_cancelled`,
            [schedule_id, date, subject || '', teacher || '', room || '', Boolean(is_replacement), Boolean(is_cancelled)]
        );
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Загрузка файлов для ДЗ (Староста и Зам)
app.post('/api/upload', async (req, res) => {
    const { filename, mime_type, data_base64, userRole } = req.body;
    if (!canManage(userRole)) return res.status(403).json({ error: 'Нет прав!' });
    if (!filename || !data_base64) return res.status(400).json({ error: 'Файл не передан' });

    try {
        const result = await pool.query(
            `INSERT INTO uploaded_files (filename, mime_type, data_base64) VALUES ($1, $2, $3) RETURNING id, filename`,
            [filename, mime_type || 'application/octet-stream', data_base64]
        );
        res.json({ url: `/api/files/${result.rows[0].id}`, filename: result.rows[0].filename });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Скачивание / открытие загруженного файла ДЗ
app.get('/api/files/:id', async (req, res) => {
    try {
        const result = await pool.query(`SELECT filename, mime_type, data_base64 FROM uploaded_files WHERE id = $1`, [req.params.id]);
        if (result.rows.length === 0) return res.status(404).send('Файл не найден');

        const file = result.rows[0];
        const base64Clean = file.data_base64.includes(',') ? file.data_base64.split(',')[1] : file.data_base64;
        const buffer = Buffer.from(base64Clean, 'base64');

        res.setHeader('Content-Type', file.mime_type);
        res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(file.filename)}`);
        res.send(buffer);
    } catch (err) { res.status(500).send('Ошибка чтения файла'); }
});

// Получение посещаемости
app.get('/api/attendance', async (req, res) => {
    const { date, schedule_id } = req.query;
    try {
        let query = `SELECT student_id, status, comment FROM attendance WHERE 1=1`;
        let params = [];
        if (date) {
            params.push(date);
            query += ` AND date = $${params.length}`;
        }
        if (schedule_id) {
            params.push(schedule_id);
            query += ` AND schedule_id = $${params.length}`;
        }
        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Сохранение посещаемости (Староста и Зам)
app.post('/api/attendance', async (req, res) => {
    const { date, schedule_id, records, userRole } = req.body;
    if (!canManage(userRole)) return res.status(403).json({ error: 'Нет прав!' });

    try {
        await pool.query(`DELETE FROM attendance WHERE date = $1 AND schedule_id = $2`, [date, schedule_id]);
        for (const r of records) {
            if (r.status !== 'present') {
                await pool.query(
                    `INSERT INTO attendance (date, schedule_id, student_id, status, comment) VALUES ($1, $2, $3, $4, $5)`,
                    [date, schedule_id, r.student_id, r.status, r.comment || '']
                );
            }
        }
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Статистика группы с фильтрацией по периоду (неделя, месяц, От – До)
app.get('/api/stats', async (req, res) => {
    const { from, to } = req.query;
    try {
        let joinConditions = ['u.id = a.student_id'];
        let params = [];

        if (from) {
            params.push(from);
            joinConditions.push(`a.date >= $${params.length}`);
        }
        if (to) {
            params.push(to);
            joinConditions.push(`a.date <= $${params.length}`);
        }

        const query = `
            SELECT u.id as student_id, u.full_name as name, u.subgroup,
                COALESCE(SUM(CASE WHEN a.status = 'absent_invalid' THEN 1 ELSE 0 END), 0) as invalid_absences,
                COALESCE(SUM(CASE WHEN a.status = 'absent_valid' THEN 1 ELSE 0 END), 0) as valid_absences,
                COUNT(a.id) as total_absences
            FROM users u
            LEFT JOIN attendance a ON ${joinConditions.join(' AND ')}
            WHERE u.role IN ('student', 'zam')
            GROUP BY u.id, u.full_name, u.subgroup
            ORDER BY total_absences DESC, u.full_name ASC
        `;
        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Пропуски конкретного студента (с фильтрацией по датам и актуальным названием предмета при замене)
app.get('/api/student-absences', async (req, res) => {
    const { student_id, from, to } = req.query;
    try {
        let query = `
            SELECT a.date,
                   s.day_of_week,
                   s.pair_number,
                   COALESCE(NULLIF(o.subject, ''), s.subject) as subject,
                   a.status,
                   a.comment
            FROM attendance a
            JOIN schedule s ON a.schedule_id = s.id
            LEFT JOIN schedule_overrides o ON s.id = o.schedule_id AND a.date = o.date
            WHERE a.student_id = $1
        `;
        let params = [student_id];

        if (from) {
            params.push(from);
            query += ` AND a.date >= $${params.length}`;
        }
        if (to) {
            params.push(to);
            query += ` AND a.date <= $${params.length}`;
        }

        query += ` ORDER BY a.date DESC, s.pair_number ASC`;

        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Статус выполнения ДЗ студентом
app.get('/api/homework-status', async (req, res) => {
    const { student_id, date, schedule_id } = req.query;
    try {
        const result = await pool.query(
            `SELECT is_completed FROM student_homework_status WHERE student_id = $1 AND date = $2 AND schedule_id = $3`,
            [student_id, date, schedule_id]
        );
        res.json(result.rows[0] || { is_completed: false });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/homework-status', async (req, res) => {
    const { student_id, date, schedule_id, is_completed } = req.body;
    try {
        await pool.query(
            `INSERT INTO student_homework_status (student_id, date, schedule_id, is_completed) 
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (student_id, date, schedule_id) 
             DO UPDATE SET is_completed = EXCLUDED.is_completed`,
            [student_id, date, schedule_id, is_completed]
        );
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.listen(PORT, () => console.log(`Сервер запущен на порту ${PORT}`));
