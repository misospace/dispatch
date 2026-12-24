ALTER TABLE "PrFixQueueItem"
    ADD COLUMN "completedReviewHeadSha" TEXT,
    ADD COLUMN "completedReviewWatermark" INTEGER,
    ADD COLUMN "publicationReceipt" TEXT;

ALTER TABLE "PrFixEvidence" ADD COLUMN "deliveredFeedback" TEXT;
