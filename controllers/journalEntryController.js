const db = require("../db/connection");
const { requireFinancialYearForMutation } = require("../services/financialYearService");
const { createManualJournal } = require("../services/manualJournalService");

exports.createJournalEntry = async (req, res) => {
    try {
        const result = await createManualJournal(req.body, req.user, req.headers?.["idempotency-key"]);
        res.locals = res.locals || {};
        res.locals.manualJournalReplay = result.duplicate;
        return res.status(result.duplicate ? 200 : 201).json(result);
    } catch (error) {
        const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
        const code = status === 500 ? "MANUAL_JOURNAL_FAILED" : error.code;
        return res.status(status).json({ success: false, code, message: code });
    }
};
/**
 * GET ALL JOURNAL ENTRIES
 */
exports.getAllJournalEntries = async (req, res) => {

    try {
        const companyId = req.user.company_id;
        const search = String(req.query.search || "").trim();
        const sourceType = String(req.query.source_type || "all").trim().toLowerCase();
        const dateFrom = String(req.query.date_from || "").trim();
        const dateTo = String(req.query.date_to || "").trim();
        const conditions = ["je.company_id = ?"];
        const params = [companyId];
        const effectiveSourceType = `CASE
            WHEN re.id IS NOT NULL AND re.receipt_type = 'CUSTOMER' THEN 'customer_receipt'
            WHEN re.id IS NOT NULL THEN 'receipt_entry'
            ELSE COALESCE(NULLIF(LOWER(je.source_type), ''), 'manual')
        END`;

        if (dateFrom) {
            conditions.push("je.journal_date >= ?");
            params.push(dateFrom);
        }
        if (dateTo) {
            conditions.push("je.journal_date <= ?");
            params.push(dateTo);
        }
        if (sourceType === "manual") {
            conditions.push(`${effectiveSourceType} = 'manual'`);
        } else if (sourceType === "automatic") {
            conditions.push(`${effectiveSourceType} <> 'manual'`);
        } else if (sourceType !== "all") {
            conditions.push(`${effectiveSourceType} = ?`);
            params.push(sourceType);
        }
        if (search) {
            conditions.push("(je.journal_no LIKE ? OR je.narration LIKE ?)");
            const term = `%${search}%`;
            params.push(term, term);
        }

        const [rows] = await db.execute(
            `SELECT je.id, je.journal_no, DATE_FORMAT(je.journal_date, '%Y-%m-%d') AS journal_date, je.narration,
                    je.total_debit, je.total_credit, ${effectiveSourceType} AS source_type, je.source_id,
                    CASE
                      WHEN ${effectiveSourceType} = 'manual' THEN 'manual'
                      ELSE 'automatic'
                    END AS source_category
             FROM journal_entries je
             LEFT JOIN receipt_entries re
               ON re.company_id = je.company_id
              AND re.journal_entry_id = je.id
             WHERE ${conditions.join(" AND ")}
             ORDER BY je.journal_date DESC, je.id DESC`,
            params
        );

        res.status(200).json({
            success: true,
            data: rows
        });

    } catch (error) {

        console.log("GET JOURNAL ERROR:", error);

        res.status(500).json({
            success: false,
            message: "An unexpected error occurred",
            code: "INTERNAL_SERVER_ERROR",
            request_id: req.requestId || null
        });

    }

};




/**
 * GET SINGLE JOURNAL ENTRY
 */
exports.getSingleJournalEntry = async (req, res) => {

    try {

        const { id } = req.params;
        const company_id = req.user.company_id;

        /**
         * GET MASTER
         */
        const [journalRows] = await db.execute(
            `
            SELECT je.*, DATE_FORMAT(je.journal_date, '%Y-%m-%d') AS business_date,
                   CASE
                     WHEN re.id IS NOT NULL AND re.receipt_type = 'CUSTOMER' THEN 'customer_receipt'
                     WHEN re.id IS NOT NULL THEN 'receipt_entry'
                     ELSE COALESCE(NULLIF(LOWER(je.source_type), ''), 'manual')
                   END AS history_source_type
            FROM journal_entries je
            LEFT JOIN receipt_entries re
              ON re.company_id = je.company_id
             AND re.journal_entry_id = je.id
            WHERE je.id = ?
            AND je.company_id = ?
            `,
            [id, company_id]
        );

        if (!journalRows.length) {
            return res.status(404).json({
                success: false,
                message: "Journal entry not found"
            });
        }

        /**
         * GET DETAILS
         */
        const [detailRows] = await db.execute(
            `
            SELECT
                d.*,
                a.account_name,
                a.account_code
            FROM journal_entry_details d
            INNER JOIN journal_entries je
            ON je.id = d.journal_entry_id
            LEFT JOIN accounts a
            ON d.account_id = a.id
            AND a.company_id = je.company_id
            WHERE d.journal_entry_id = ?
            AND je.company_id = ?
            `,
            [id, company_id]
        );

        // Keep the calendar date independent of the Node process time zone.
        const { business_date, history_source_type, ...journal } = journalRows[0];
        res.status(200).json({
            success: true,
            journal: { ...journal, journal_date: business_date, source_type: history_source_type },
            details: detailRows
        });

    } catch (error) {

        console.log("GET SINGLE JOURNAL ERROR:", error);

        res.status(500).json({
            success: false,
            message: "An unexpected error occurred",
            code: "INTERNAL_SERVER_ERROR",
            request_id: req.requestId || null
        });

    }

};




/**
 * DELETE JOURNAL ENTRY
 */
exports.deleteJournalEntry = async (req, res) => {
    let connection;
    try {

        const { id } = req.params;
        const company_id = req.user.company_id;

        connection = await db.getConnection();
        await connection.beginTransaction();
        const [journalRows] = await connection.execute(
            "SELECT id,financial_year_id FROM journal_entries WHERE id=? AND company_id=? FOR UPDATE",
            [id, company_id]
        );
        if (!journalRows.length) { await connection.rollback(); return res.status(404).json({ success: false, message: "Journal entry not found" }); }
        await requireFinancialYearForMutation(company_id, journalRows[0].financial_year_id, connection);
        const [result] = await connection.execute(
            `
            DELETE FROM journal_entries
            WHERE id = ?
            AND company_id = ?
            `,
            [id, company_id]
        );

        if (result.affectedRows === 0) {
            await connection.rollback();
            return res.status(404).json({
                success: false,
                message: "Journal entry not found"
            });
        }

        await connection.commit();
        res.status(200).json({
            success: true,
            message: "Journal entry deleted successfully"
        });

    } catch (error) {

        if (connection) await connection.rollback();

        if (error.errno === 1644 && error.sqlMessage === "MANUAL_JOURNAL_PROVENANCE_IMMUTABLE") {
            return res.status(409).json({ success: false, code: "MANUAL_JOURNAL_PROVENANCE_IMMUTABLE", message: "Completed manual journals cannot be changed or deleted" });
        }

        res.status(error.status || 500).json({
            success: false,
            message: error.status ? error.message : "Server error",
            ...(error.code ? { code: error.code } : {})
        });
    } finally {
        if (connection && typeof connection.release === "function") connection.release();
    }

};
