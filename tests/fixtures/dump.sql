-- MySQL dump
CREATE TABLE `people` (
  `id` int NOT NULL AUTO_INCREMENT,
  `name` varchar(50) DEFAULT NULL,
  `note` text,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
INSERT INTO `people` VALUES (1,'Ada Lovelace','First programmer'),(2,'O\'Brien',NULL),(3,'Zoë','Line one\nLine two, with comma');
