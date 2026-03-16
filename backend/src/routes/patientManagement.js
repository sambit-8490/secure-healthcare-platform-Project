const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');

const authenticate = require('../middleware/authenticate');
const authorizeByUserId = require('../middleware/authorizeByUserId');

const MedicalRecord = require('../models/MedicalRecord');
const User = require('../models/User');
const Consent = require('../models/Consent');

const encryptionService = require('../services/encryptionService');
const { logAuditEvent } = require('../services/auditService');


// ============================================================
// 1. DOCTOR: Create EHR Entry (Encrypted)
// ============================================================
router.post('/doctor/ehr', authenticate, authorizeByUserId(['D']), async (req, res) => {
    try {
        const { patientId, title, diagnosis, details, prescription, recordType, vitals } = req.body;

        const patient = await User.findOne({ userId: patientId, role: 'PATIENT' });

        if (!patient) {
            return res.status(404).json({ message: 'Patient not found' });
        }

        const record = new MedicalRecord({
            patientId,
            title,
            diagnosis: encryptionService.encrypt(diagnosis),
            details: encryptionService.encrypt(details),
            prescription: prescription ? encryptionService.encrypt(prescription) : '',
            recordType: recordType || 'GENERAL',
            createdBy: req.user.userId,
            metadata: { vitals: vitals || {} }
        });

        await record.save();

        logAuditEvent({
            userId: req.user.userId,
            action: 'CREATE_EHR',
            resource: patientId,
            outcome: 'SUCCESS',
            method: 'POST'
        });

        res.status(201).json({
            message: 'EHR record created successfully (Encrypted)',
            record
        });

    } catch (error) {
        console.error('Error creating EHR:', error);
        res.status(500).json({ error: error.message });
    }
});


// ============================================================
// 2. DOCTOR: View Patient EHR (Consent Required + Decrypted)
// ============================================================
router.get('/doctor/ehr/:patientId', authenticate, authorizeByUserId(['D']), async (req, res) => {

    try {

        const { patientId } = req.params;
        const doctorId = req.user.userId;

        const consent = await Consent.findOne({
            patientId,
            doctorId,
            status: 'ACTIVE',
            $or: [
                { expiresAt: { $gt: new Date() } },
                { expiresAt: null }
            ]
        });

        if (!consent) {

            logAuditEvent({
                userId: doctorId,
                action: 'VIEW_EHR',
                resource: patientId,
                outcome: 'DENIED',
                reason: 'NO_ACTIVE_CONSENT',
                method: 'GET'
            });

            return res.status(403).json({
                error: 'CONSENT_REQUIRED',
                message: 'No active consent from patient.'
            });

        }

        const records = await MedicalRecord.find({ patientId }).sort({ createdAt: -1 });

        const decryptedRecords = records.map(r => {

            const doc = r.toObject();

            doc.diagnosis = encryptionService.decrypt(doc.diagnosis);
            doc.details = encryptionService.decrypt(doc.details);
            doc.prescription = encryptionService.decrypt(doc.prescription);

            return doc;

        });

        logAuditEvent({
            userId: doctorId,
            action: 'VIEW_EHR',
            resource: patientId,
            outcome: 'SUCCESS',
            method: 'GET'
        });

        res.json({
            patientId,
            records: decryptedRecords
        });

    } catch (error) {

        console.error('Error fetching EHR:', error);
        res.status(500).json({ error: error.message });

    }

});


// ============================================================
// 3. NURSE: View Vitals Only
// ============================================================
router.get('/nurse/vitals/:patientId', authenticate, authorizeByUserId(['N']), async (req, res) => {

    try {

        const { patientId } = req.params;

        const records = await MedicalRecord.find({ patientId }).sort({ createdAt: -1 });

        const vitalsOnly = records.map(r => ({
            recordId: r._id,
            recordType: r.recordType,
            vitals: r.metadata?.vitals || {},
            createdAt: r.createdAt
        }));

        logAuditEvent({
            userId: req.user.userId,
            action: 'VIEW_VITALS',
            resource: patientId,
            outcome: 'SUCCESS',
            method: 'GET'
        });

        res.json({
            patientId,
            vitals: vitalsOnly
        });

    } catch (error) {

        console.error('Error fetching vitals:', error);
        res.status(500).json({ error: error.message });

    }

});


// ============================================================
// 3b. NURSE: View Care Notes
// ============================================================
router.get('/nurse/notes/:patientId', authenticate, authorizeByUserId(['N']), async (req, res) => {

    try {

        const { patientId } = req.params;

        const records = await MedicalRecord.find({ patientId }).sort({ createdAt: -1 });

        const notesOnly = records.map(r => ({
            recordId: r._id,
            recordType: r.recordType,
            title: r.title,
            careNotes: r.careNotes || [],
            createdAt: r.createdAt
        }));

        logAuditEvent({
            userId: req.user.userId,
            action: 'VIEW_CARE_NOTES',
            resource: patientId,
            outcome: 'SUCCESS',
            method: 'GET'
        });

        res.json({
            patientId,
            records: notesOnly
        });

    } catch (error) {

        console.error('Error fetching care notes:', error);
        res.status(500).json({ error: error.message });

    }

});


// ============================================================
// 3c. NURSE: Add Care Note (FIXED)
// ============================================================
router.post('/nurse/notes/:recordId', authenticate, authorizeByUserId(['N']), async (req, res) => {

    try {

        const { recordId } = req.params;
        const { note } = req.body;
        const nurseId = req.user.userId;

        if (!note || note.trim() === '') {
            return res.status(400).json({ message: 'Note content is required' });
        }

        // 🔐 Prevent CastError
        if (!mongoose.Types.ObjectId.isValid(recordId)) {
            return res.status(400).json({
                error: 'INVALID_RECORD_ID',
                message: 'Record ID must be a valid MongoDB ObjectId'
            });
        }

        const record = await MedicalRecord.findById(recordId);

        if (!record) {
            return res.status(404).json({ message: 'Record not found' });
        }

        record.careNotes = record.careNotes || [];

        record.careNotes.push({
            note: note.trim(),
            addedBy: nurseId,
            addedAt: new Date()
        });

        await record.save();

        logAuditEvent({
            userId: nurseId,
            action: 'ADD_CARE_NOTE',
            resource: recordId,
            outcome: 'SUCCESS',
            method: 'POST',
            targetUserId: record.patientId
        });

        res.status(201).json({
            message: 'Care note added successfully',
            careNotes: record.careNotes
        });

    } catch (error) {

        console.error('Error adding care note:', error);
        res.status(500).json({ error: error.message });

    }

});


module.exports = router;
